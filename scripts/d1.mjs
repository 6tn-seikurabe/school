#!/usr/bin/env node
// D1へのクエリ実行（固定スクリプト経由に集約し、承認をしやすくする）
// 使い方: node scripts/d1.mjs "SELECT COUNT(*) AS c FROM trial_students"
//         node scripts/d1.mjs "DELETE FROM invite_codes WHERE label=?1" '["test"]'
import { d1Query } from "./cf.mjs";

const sql = process.argv[2];
if (!sql) {
  console.error('使い方: node scripts/d1.mjs "<SQL>" [paramsJSON]');
  process.exit(2);
}
const params = process.argv[3] ? JSON.parse(process.argv[3]) : [];
console.log(JSON.stringify(d1Query(sql, params), null, 1));
