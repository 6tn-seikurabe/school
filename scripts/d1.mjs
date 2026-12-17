#!/usr/bin/env node
// 本番 D1 へのクエリ実行（固定スクリプト経由に集約し、承認をしやすくする）
// 使い方:
//   読むだけ（SELECT）はそのまま:
//     node scripts/d1.mjs "SELECT COUNT(*) AS c FROM trial_students"
//   書き換え（INSERT / UPDATE / DELETE）は、明示の指定と確認が要る:
//     node scripts/d1.mjs "UPDATE trial_batches SET status='closed' WHERE id=?1" '["<id>"]' --write --confirm muse-gakuen
//   先に docs/runbook.md の「D1 の復元点を控える」を済ませること。
//   テーブルの作成・変更・削除（CREATE / ALTER / DROP）はここからは流せない（migrations/ を通す）。
//   1回に流せるのは1文だけ。
import { d1Query } from "./cf.mjs";
import { classifySql } from "./sqlguard.mjs";

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith("--")));
const confirmAt = args.indexOf("--confirm");
const confirm = confirmAt >= 0 ? args[confirmAt + 1] : null;
const positional = args.filter((a, i) => !a.startsWith("--") && !(confirmAt >= 0 && i === confirmAt + 1));
const sql = positional[0];
if (!sql) {
  console.error('使い方: node scripts/d1.mjs "<SQL>" [paramsJSON] [--write --confirm muse-gakuen]');
  process.exit(2);
}
const kind = classifySql(sql);
if (kind === "multi" || kind === "empty") {
  console.error("1回に流せるのは1文だけです。");
  process.exit(2);
}
if (kind === "schema") {
  console.error("テーブルの作成・変更・削除は、ここからは流せません。migrations/ にファイルを足し、main に入れてから適用してください（docs/branching.md）。");
  process.exit(2);
}
if (kind === "write") {
  if (!flags.has("--write") || confirm !== "muse-gakuen") {
    console.error("これは本番のデータを書き換える文です。実行するには --write --confirm muse-gakuen を付けてください。");
    console.error("先に D1 の復元点を控えること（docs/runbook.md）。まず同じ条件の SELECT で、対象の行を確かめてください。");
    process.exit(2);
  }
  console.error("本番 D1 を書き換えます:", sql);
}
const params = positional[1] ? JSON.parse(positional[1]) : [];
console.log(JSON.stringify(await d1Query(sql, params), null, 1));
