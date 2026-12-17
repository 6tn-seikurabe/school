#!/usr/bin/env node
// 体験入学の検証データを掃除して、ゼロ点（クラス・生徒・計測の記録が空、次の期生番号が1）に戻す。
// 1期生の開校前にだけ使う。開校後に使うと、期生番号と計測の記録が消える。
// 招待コードは、テスト用（is_test=1）と label に test を含むものだけ削除する。
// 使い方: node scripts/cleanup-trial.mjs
import { d1Query } from "./cf.mjs";

const ids = (await d1Query("SELECT student_id FROM trial_students")).map((r) => r.student_id);
console.log("trial students:", ids.length);
for (const sql of [
  "DELETE FROM trial_submissions WHERE student_id IN (SELECT student_id FROM trial_students)",
  "DELETE FROM trial_attendance WHERE student_id IN (SELECT student_id FROM trial_students)",
  "DELETE FROM trial_webhooks WHERE student_id IN (SELECT student_id FROM trial_students)",
  "DELETE FROM audit_log WHERE actor IN (SELECT student_id FROM trial_students)",
  "DELETE FROM rate_counters WHERE student_id IN (SELECT student_id FROM trial_students)",
  "DELETE FROM trial_students",
  // 計測の記録（#69）。動作確認の記録を1期生に混ぜない
  "DELETE FROM trial_events",
  "DELETE FROM trial_reads",
  "DELETE FROM trial_reject_counts",
  "DELETE FROM rate_counters WHERE kind IN ('trial_apply', 'trial_verify_fail')",
]) await d1Query(sql);
for (const sid of ids) await d1Query("DELETE FROM students WHERE id=?1", [sid]);
await d1Query("DELETE FROM trial_batches");
await d1Query("DELETE FROM invite_codes WHERE is_test=1 OR label LIKE '%test%'");
const state = await d1Query(
  "SELECT (SELECT COUNT(*) FROM trial_students) AS ts, (SELECT COUNT(*) FROM trial_batches) AS tb," +
  " (SELECT COUNT(*) FROM invite_codes) AS ic, (SELECT COUNT(*) FROM students) AS st," +
  " (SELECT COUNT(*) FROM trial_events) AS ev, (SELECT COALESCE(MAX(cohort_no), 0) + 1 FROM trial_batches) AS next_cohort");
console.log("state:", JSON.stringify(state));
