#!/usr/bin/env node
// 本番へのデプロイ（#26）。経路はこれ1つ（npm run deploy）。手順の決まりは docs/branching.md と docs/runbook.md。
// 使い方:
//   npm run deploy:check     確かめるだけ（本番を変えない）
//   npm run deploy           確かめてからデプロイする
//   npm run deploy -- --during-class   開校中のクラスがあっても出す（判断者の明示の指示があるときだけ）
// 次のどれかに当たると、デプロイせずに止まる:
//   1. 手元に未コミットの変更がある／HEAD が origin/main と同じでない（main ＝ 本番）
//   2. テストが通らない
//   3. 本番のコードが main に入っているコミットと一致しない（main にないコードが本番で動いている）
//   4. 本番にまだ適用していないマイグレーションがある（先に npm run db:remote。コードを先に出さない）
//   5. 開校中のクラスがある
// デプロイのあと、/api/health で版と D1 を確かめ、Cron の登録を確かめ、付けるタグを表示する。
// 認証は環境変数 CLOUDFLARE_API_TOKEN と CLOUDFLARE_ACCOUNT_ID（wrangler と同じ）。
import { execFileSync } from "node:child_process";
import { git, wrangler, ROOT, DB_NAME, LIVE_URL } from "./cf.mjs";
import { checkLive, pendingMigrations, openClasses, liveHealth, liveCommitVar, liveCrons, tomlCrons } from "./live.mjs";

const args = new Set(process.argv.slice(2));
const checkOnly = args.has("--check");
const stop = (message) => { console.error(`\n止めました: ${message}`); process.exit(1); };
const step = (n, text) => console.log(`\n[${n}] ${text}`);

step(1, "main と手元の状態");
if (git(["status", "--porcelain"])) stop("手元に未コミットの変更があります。main のコミットからだけデプロイします。");
git(["fetch", "--quiet", "origin", "main"]);
const head = git(["rev-parse", "HEAD"]);
if (head !== git(["rev-parse", "origin/main"])) stop("HEAD が origin/main と同じではありません。main を最新にして、main からデプロイしてください。");
const commit = head.slice(0, 12);
console.log(`デプロイするコミット: ${commit}`);

step(2, "テスト");
try { execFileSync("npm", ["test"], { cwd: ROOT, stdio: ["ignore", "ignore", "inherit"] }); } catch { stop("npm test が通りません。"); }
console.log("npm test は通りました");

step(3, "本番と main の一致");
const live = await checkLive();
if (!live.ok) stop(live.reason);
console.log(`本番はコミット ${live.commit.slice(0, 12)}（${live.source}）と一致しています${live.exact ? "" : "（改行と書き出し名の違いを除く）"}`);
if (live.commit === head) console.log("（本番はすでにこのコミットです）");

step(4, "マイグレーション");
const pending = await pendingMigrations();
if (pending.length) {
  stop(`本番にまだ適用していないマイグレーションがあります: ${pending.join(", ")}\n` +
    "  先に D1 の復元点を控え（npx wrangler d1 time-travel info " + DB_NAME + "）、npm run db:remote で適用してから、もう一度実行してください。");
}
console.log("未適用のマイグレーションはありません");

step(5, "開校中のクラス");
const open = await openClasses();
if (open && !args.has("--during-class")) {
  stop(`開校中のクラスが ${open} つあります。開校中はデプロイしません（docs/runbook.md）。判断者の明示の指示があるときだけ --during-class を付けてください。`);
}
console.log(open ? `開校中のクラスが ${open} つありますが、--during-class の指定で続けます` : "開校中のクラスはありません");

if (checkOnly) {
  console.log("\nデプロイできる状態です（--check なので、ここで終わります）。");
  process.exit(0);
}

step(6, "デプロイ");
// GIT_COMMIT は計測の版と /api/health に出る（docs/metrics.md）
wrangler(["deploy", "--var", `GIT_COMMIT:${commit}`], { stdio: "inherit" });

step(7, "デプロイ後の確認");
let health = null;
for (let i = 0; i < 12; i++) {
  health = await liveHealth();
  if (health.status === 0) break; // この環境から本番のサイトに届かない
  if (String(health.json?.version ?? "").startsWith(commit) && health.json?.db === "ok") break;
  await new Promise((r) => setTimeout(r, 5000));
}
let healthUnchecked = false;
if (health.status === 0) {
  // サイトに届かない環境（接続先が限られている等）。Cloudflare の設定でコミットだけ確かめ、/api/health は未確認として残す
  const v = await liveCommitVar();
  if (v !== commit) stop(`本番の設定の GIT_COMMIT が ${commit} になっていません（今は ${v ?? "なし"}）。`);
  healthUnchecked = true;
  console.log(`本番の設定の GIT_COMMIT は ${commit} です。`);
  console.log(`【未確認】この環境から ${LIVE_URL} に届かないため、/api/health（D1 とマイグレーション）は確かめていません。届く環境で確かめてください。`);
} else {
  if (!String(health.json?.version ?? "").startsWith(commit)) stop(`/api/health の版が ${commit} になりません（今は ${health.json?.version ?? "不明"}）。`);
  if (health.json.db !== "ok") stop(`/api/health の db が ${health.json.db} です。マイグレーションが足りない可能性があります。`);
  console.log(`/api/health: version=${health.json.version} db=${health.json.db}`);
}
const [crons, want] = [await liveCrons(), tomlCrons()];
if (JSON.stringify(crons) !== JSON.stringify(want)) stop(`Cron の登録が wrangler.toml と違います（本番: ${crons.join(" / ") || "なし"}）。`);
console.log(`Cron: ${crons.join(" / ")}`);

const now = new Date(Date.now() + 9 * 3600 * 1000).toISOString();
const tag = `deploy-${now.slice(0, 10).replaceAll("-", "")}-${now.slice(11, 16).replace(":", "")}`;
console.log(`\nデプロイしました${healthUnchecked ? "（/api/health は未確認）" : ""}。続けて、タグを付けて push し、スモークテストを通してください（docs/runbook.md）:`);
console.log(`  git tag ${tag} ${commit} && git push origin ${tag}`);
console.log(`  node scripts/admin.mjs issue-invites --count 1 --test --label-prefix smoke`);
console.log(`  node scripts/smoke.mjs --base ${LIVE_URL} --invite-file <書き出されたファイル> --commit ${commit}`);
