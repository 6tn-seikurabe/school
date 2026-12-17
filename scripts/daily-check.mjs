#!/usr/bin/env node
// 1日1回の確認（#72）。本番 D1 を読むだけで、シークレットは使わない（ENROLL_SECRET を付け替えない）。
// 使い方: node scripts/daily-check.mjs            （要点だけ）
//         node scripts/daily-check.mjs --json     （全部）
// 見るもの：全体停止・止まったクラス・停止中の生徒とクラス・失敗の件数と内訳・通知の失敗・記録の行数。
// 名前・本文・URL・トークンは読まない。クエリは運営 API（GET /api/admin/trial/status）と同じ（src/ops.js）。
// 「確認すべき点」が出たら docs/runbook.md の該当する手順へ。
import { d1Query } from "./cf.mjs";
import { STATUS_QUERIES, statusAlerts } from "../src/ops.js";

const out = { checked_at: new Date().toISOString() };
for (const [key, sql] of Object.entries(STATUS_QUERIES)) out[key] = await d1Query(sql);
out.alerts = statusAlerts(out);
if (process.argv.includes("--json")) {
  console.log(JSON.stringify(out, null, 1));
} else {
  console.log(`確認した時刻: ${out.checked_at}`);
  console.log("クラス:");
  for (const b of out.classes) {
    console.log(`  ${b.cohort_no ?? "テスト"}期 ${b.batch_id} ${b.status} セッション${b.current_session} 入学確定${b.enrolled}名 清書${b.finals}件 期限 ${b.session_deadline_at ?? "-"}${b.suspended_at ? " 【停止中】" : ""}`);
  }
  console.log("記録の行数:", JSON.stringify(out.rows[0]));
  console.log("失敗の内訳（24時間、生徒が分かるもの）:", out.failures_24h.length ? "" : "なし");
  for (const f of out.failures_24h) console.log(`  ${f.event} ${f.outcome} ${f.attr ?? ""} ×${f.count}`);
  console.log("失敗の件数（昨日と今日、生徒が分からないもの）:", out.rejects_2d.length ? "" : "なし");
  for (const f of out.rejects_2d) console.log(`  ${f.day} ${f.route} ${f.outcome} ×${f.count}`);
  console.log(out.alerts.length ? "確認すべき点:" : "確認すべき点: なし");
  for (const a of out.alerts) console.log(`  - ${a}`);
}
process.exit(out.alerts.length ? 1 : 0);
