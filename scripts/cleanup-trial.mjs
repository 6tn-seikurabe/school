#!/usr/bin/env node
// 体験入学の検証データを掃除して空状態に戻す（招待コードは label に test を含むものだけ削除）
// 使い方: node scripts/cleanup-trial.mjs
import { d1Query } from "./cf.mjs";

const ids = d1Query("SELECT student_id FROM trial_students").map((r) => r.student_id);
console.log("trial students:", ids.length);
for (const sql of [
  "DELETE FROM trial_submissions WHERE student_id IN (SELECT student_id FROM trial_students)",
  "DELETE FROM trial_attendance WHERE student_id IN (SELECT student_id FROM trial_students)",
  "DELETE FROM trial_webhooks WHERE student_id IN (SELECT student_id FROM trial_students)",
  "DELETE FROM audit_log WHERE actor IN (SELECT student_id FROM trial_students)",
  "DELETE FROM rate_counters WHERE student_id IN (SELECT student_id FROM trial_students)",
  "DELETE FROM trial_students",
]) d1Query(sql);
for (const sid of ids) d1Query("DELETE FROM students WHERE id=?1", [sid]);
d1Query("DELETE FROM trial_batches");
d1Query("DELETE FROM invite_codes WHERE label LIKE '%test%'");
const state = d1Query(
  "SELECT (SELECT COUNT(*) FROM trial_students) AS ts, (SELECT COUNT(*) FROM trial_batches) AS tb," +
  " (SELECT COUNT(*) FROM invite_codes) AS ic, (SELECT COUNT(*) FROM students) AS st");
console.log("state:", JSON.stringify(state));
