// 運営の操作（#30、#72）：生徒・クラスの停止と再開、生徒トークンの再発行、全体停止、
// 期限の延長、クラスへの告知、障害復旧のあとの消し直し、1日1回の確認。
// どれも x-enroll-secret が必要（index.js で確かめる）。操作はすべて監査ログに残す。
// 手順は docs/runbook.md。
import { json, sha256Hex, randomToken, notifyBatch, deleteTrialStudent, NOTICES, LOBBY_ID, PAUSED_SQL } from "./trial.js";
import { recordEvent, appVersion } from "./metrics.js";

// 停止の理由は決まったコードだけ（自由文にしない。個人情報や経緯を DB に書かないため）
export const SUSPEND_REASONS = ["safety_review", "impersonation", "token_leak", "operator"];
export const PAUSE_REASONS = ["maintenance", "incident", "operator"];
const REASON_ERROR = (list) => `reason は ${list.join(" / ")} のどれかで指定してください`;
const NOT_FOUND = "対象が見つかりません";

async function opAudit(env, action, detail = "") {
  await env.DB.prepare("INSERT INTO audit_log (actor, action, detail) VALUES ('operator', ?1, ?2)").bind(action, detail).run();
}
// ISO の時刻を秒数だけ後ろへずらす SQL（止めていた時間のぶん期限を延ばす）
const SHIFT_SQL = (col, param) => `strftime('%Y-%m-%dT%H:%M:%fZ', ${col}, '+' || ${param} || ' seconds')`;

async function studentOp(env, ctx, id, op, body) {
  const st = await env.DB.prepare(
    "SELECT student_id, batch_id, enrollment_stage, suspended_at FROM trial_students WHERE student_id=?1"
  ).bind(id).first();
  if (!st) return json({ error: NOT_FOUND }, 404);
  const now = new Date().toISOString();
  if (op === "suspend") {
    if (!SUSPEND_REASONS.includes(body.reason)) return json({ error: REASON_ERROR(SUSPEND_REASONS) }, 400);
    const r = await env.DB.prepare(
      "UPDATE trial_students SET suspended_at=?2, suspend_reason=?3 WHERE student_id=?1 AND suspended_at IS NULL"
    ).bind(id, now, body.reason).run();
    if (r.meta?.changes) {
      await opAudit(env, "trial_student_suspended", `${id} reason=${body.reason}`);
      await recordEvent(env, { batchId: st.batch_id, studentId: id, event: "student_suspended", attr: body.reason });
    }
    return json({ ok: true, student_id: id, suspended: true, changed: Boolean(r.meta?.changes) });
  }
  if (op === "resume") {
    const r = await env.DB.prepare(
      "UPDATE trial_students SET suspended_at=NULL, suspend_reason=NULL WHERE student_id=?1 AND suspended_at IS NOT NULL"
    ).bind(id).run();
    if (r.meta?.changes) {
      await opAudit(env, "trial_student_resumed", id);
      await recordEvent(env, { batchId: st.batch_id, studentId: id, event: "student_resumed" });
    }
    return json({ ok: true, student_id: id, suspended: false, changed: Boolean(r.meta?.changes) });
  }
  if (op === "token") {
    // 生徒トークンの再発行。古いトークンはこの時点で使えなくなる（ハッシュを置き換える）
    const token = randomToken();
    await env.DB.prepare("UPDATE trial_students SET token_hash=?2 WHERE student_id=?1").bind(id, await sha256Hex(token)).run();
    await opAudit(env, "trial_token_reissued", id);
    await recordEvent(env, { batchId: st.batch_id, studentId: id, event: "token_reissued" });
    return json({
      ok: true, student_id: id, student_token: token,
      notice: "student_token の平文はこの応答で一度だけ表示されます。古いトークンは無効になりました。持ち主に安全な経路で渡してください。",
    }, 201);
  }
  if (op === "purge") {
    // 運営による全削除。本人の退学・全削除と同じ範囲を消す。
    // 使うのは、D1 を過去に戻したあとで「戻す前に退学していた生徒」を消し直すときだけ（docs/runbook.md）
    if (body.confirm !== "PURGE") {
      return json({ error: "消し直しには確認が必要です。body に {\"confirm\":\"PURGE\"} を送ってください。取り消せません。" }, 400);
    }
    const advanced = await deleteTrialStudent(env, ctx, st);
    await opAudit(env, "trial_student_purged", "");
    return json({ ok: true, deleted: true, batch_advanced_to: advanced });
  }
  return json({ error: "Not Found" }, 404);
}

async function batchOp(env, ctx, id, op, body) {
  const b = id === LOBBY_ID ? null : await env.DB.prepare(
    "SELECT id, status, current_session, session_deadline_at, suspended_at FROM trial_batches WHERE id=?1"
  ).bind(id).first();
  if (!b) return json({ error: NOT_FOUND }, 404);
  const now = new Date();
  const nowIso = now.toISOString();
  if (op === "suspend") {
    if (!SUSPEND_REASONS.includes(body.reason)) return json({ error: REASON_ERROR(SUSPEND_REASONS) }, 400);
    const r = await env.DB.prepare(
      "UPDATE trial_batches SET suspended_at=?2, suspend_reason=?3 WHERE id=?1 AND suspended_at IS NULL"
    ).bind(id, nowIso, body.reason).run();
    if (r.meta?.changes) {
      await opAudit(env, "trial_class_suspended", `${id} reason=${body.reason}`);
      await recordEvent(env, { batchId: id, event: "class_suspended", attr: body.reason });
      await notifyBatch(env, ctx, id, "class_suspended", { batch_status: b.status, current_session: b.current_session });
    }
    return json({ ok: true, batch_id: id, suspended: true, changed: Boolean(r.meta?.changes) });
  }
  if (op === "resume") {
    if (!b.suspended_at) return json({ ok: true, batch_id: id, suspended: false, changed: false });
    // 止めていた時間のぶん、今のセッションの期限を延ばす
    const seconds = Math.max(0, Math.ceil((now.getTime() - new Date(b.suspended_at).getTime()) / 1000));
    const r = await env.DB.prepare(
      `UPDATE trial_batches SET suspended_at=NULL, suspend_reason=NULL, notice_code='resumed', notice_at=?3,
         session_deadline_at = CASE WHEN status='ready' AND session_deadline_at IS NOT NULL
           THEN ${SHIFT_SQL("session_deadline_at", "?2")} ELSE session_deadline_at END
       WHERE id=?1 AND suspended_at=?4`
    ).bind(id, seconds, nowIso, b.suspended_at).run();
    const after = await env.DB.prepare("SELECT session_deadline_at FROM trial_batches WHERE id=?1").bind(id).first();
    if (r.meta?.changes) {
      await opAudit(env, "trial_class_resumed", `${id} seconds=${seconds}`);
      await recordEvent(env, { batchId: id, event: "class_resumed", n: seconds });
      await notifyBatch(env, ctx, id, "class_resumed", { batch_status: b.status, current_session: b.current_session, session_deadline_at: after?.session_deadline_at ?? null });
    }
    return json({ ok: true, batch_id: id, suspended: false, changed: Boolean(r.meta?.changes), extended_seconds: seconds, session_deadline_at: after?.session_deadline_at ?? null });
  }
  if (op === "deadline") {
    const h = body.extend_hours;
    if (!Number.isInteger(h) || h < 1 || h > 168) return json({ error: "extend_hours は 1〜168 の整数で指定してください" }, 400);
    if (b.status !== "ready" || !b.session_deadline_at) return json({ error: "開校中のクラスだけ期限を延ばせます" }, 409);
    // 期限をすでに過ぎていたら、今から h 時間にする（Cron が進める前に間に合ったとき）
    const base = Math.max(new Date(b.session_deadline_at).getTime(), now.getTime());
    const next = new Date(base + h * 3600 * 1000).toISOString();
    const r = await env.DB.prepare(
      `UPDATE trial_batches SET session_deadline_at=?2, notice_code='deadline_extended', notice_at=?3
       WHERE id=?1 AND status='ready' AND current_session=?4 AND session_deadline_at=?5`
    ).bind(id, next, nowIso, b.current_session, b.session_deadline_at).run();
    // 取りに行ってから書くまでの間にセッションが進んでいたら、何も変えない（次のセッションの期限を誤って延ばさない）
    if (!r.meta?.changes) return json({ error: "開校中のクラスだけ期限を延ばせます（ちょうどセッションが進みました。状態を確かめてからやり直してください）" }, 409);
    await opAudit(env, "trial_deadline_extended", `${id}:${b.current_session} hours=${h} from=${b.session_deadline_at}`);
    await recordEvent(env, { batchId: id, session: b.current_session, event: "deadline_extended", n: h });
    await notifyBatch(env, ctx, id, "deadline_extended", { batch_status: "ready", current_session: b.current_session, session_deadline_at: next });
    return json({ ok: true, batch_id: id, current_session: b.current_session, session_deadline_at: next });
  }
  if (op === "notice") {
    const code = body.code ?? null;
    if (code !== null && !Object.hasOwn(NOTICES, code)) {
      return json({ error: `code は ${Object.keys(NOTICES).join(" / ")} のどれか、消すときは null で指定してください` }, 400);
    }
    await env.DB.prepare("UPDATE trial_batches SET notice_code=?2, notice_at=?3 WHERE id=?1").bind(id, code, code ? nowIso : null).run();
    await opAudit(env, code ? "trial_notice_posted" : "trial_notice_cleared", `${id} code=${code ?? ""}`);
    if (code) {
      await recordEvent(env, { batchId: id, event: "notice_posted", attr: code });
      await notifyBatch(env, ctx, id, "notice_posted", { notice_code: code, message: `運営からのお知らせ：${NOTICES[code]}` });
    }
    return json({ ok: true, batch_id: id, notice_code: code });
  }
  return json({ error: "Not Found" }, 404);
}

async function pauseAll(env, body) {
  if (!PAUSE_REASONS.includes(body.reason)) return json({ error: REASON_ERROR(PAUSE_REASONS) }, 400);
  const now = new Date().toISOString();
  // すでに止まっていれば、止めた時刻は変えない（再開のときに延ばす時間の起点）
  const r = await env.DB.prepare("INSERT OR IGNORE INTO trial_settings (key, value, updated_at) VALUES ('paused', ?1, ?2)").bind(body.reason, now).run();
  if (r.meta?.changes) {
    await opAudit(env, "trial_service_paused", `reason=${body.reason}`);
    await recordEvent(env, { event: "service_paused", attr: body.reason });
  }
  return json({ ok: true, paused: true, changed: Boolean(r.meta?.changes) });
}
async function resumeAll(env) {
  const row = await env.DB.prepare("SELECT value, updated_at FROM trial_settings WHERE key='paused'").first();
  if (!row) return json({ ok: true, paused: false, changed: false });
  const seconds = Math.max(0, Math.ceil((Date.now() - new Date(row.updated_at).getTime()) / 1000));
  // 止めていた時間のぶん、開校中のすべてのクラスの期限を延ばしてから、停止を解く（1つのトランザクション）
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE trial_batches SET session_deadline_at = ${SHIFT_SQL("session_deadline_at", "?1")}
       WHERE status='ready' AND session_deadline_at IS NOT NULL
         AND EXISTS (SELECT 1 FROM trial_settings WHERE key='paused' AND updated_at=?2)`
    ).bind(seconds, row.updated_at),
    env.DB.prepare("DELETE FROM trial_settings WHERE key='paused' AND updated_at=?1").bind(row.updated_at),
  ]);
  await opAudit(env, "trial_service_resumed", `seconds=${seconds}`);
  await recordEvent(env, { event: "service_resumed", n: seconds });
  return json({ ok: true, paused: false, changed: true, extended_seconds: seconds });
}

// ---- 1日1回の確認（#72）----
// 読むだけのクエリの一覧。運営 API（GET /api/admin/trial/status）と、
// シークレットを使わない scripts/daily-check.mjs の両方がこれを使う。名前・本文・URL・トークンは返さない。
const ISO_NOW = (offset) => `strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '${offset}')`;
export const STATUS_QUERIES = {
  paused: "SELECT value AS reason, updated_at AS paused_at FROM trial_settings WHERE key='paused'",
  classes: `SELECT b.id AS batch_id, b.cohort_no, b.is_test, b.status, b.current_session, b.session_deadline_at,
              b.suspended_at, b.suspend_reason, b.notice_code,
              (SELECT COUNT(*) FROM trial_students t WHERE t.batch_id=b.id AND t.enrollment_stage='enrolled') AS enrolled,
              (SELECT COUNT(*) FROM trial_submissions s WHERE s.batch_id=b.id AND s.session=b.current_session AND s.phase='final') AS finals
            FROM trial_batches b WHERE b.id <> 'lobby' ORDER BY b.is_test, b.cohort_no`,
  // 止まったクラス：期限を2時間以上過ぎても進んでいない／4名そろって2時間たっても開校していない
  stalled: `SELECT b.id AS batch_id, b.cohort_no, b.status, b.current_session, b.session_deadline_at
            FROM trial_batches b
            WHERE b.suspended_at IS NULL AND b.id <> 'lobby' AND (
              (b.status='ready' AND b.session_deadline_at IS NOT NULL AND b.session_deadline_at < ${ISO_NOW("-2 hours")})
              OR (b.status='waiting' AND (SELECT COUNT(*) FROM trial_students t WHERE t.batch_id=b.id AND t.enrollment_stage='enrolled') >= 4
                  AND (SELECT MAX(t.enrolled_at) FROM trial_students t WHERE t.batch_id=b.id) < ${ISO_NOW("-2 hours")}))`,
  students: `SELECT t.student_id, t.batch_id, t.enrollment_stage, t.suspended_at, t.suspend_reason, c.label AS invite_label,
               EXISTS (SELECT 1 FROM trial_webhooks w WHERE w.student_id=t.student_id) AS webhook
             FROM trial_students t LEFT JOIN invite_codes c ON c.id=t.invite_code_id ORDER BY t.batch_id, t.joined_at`,
  invites: "SELECT id, label, used_count, max_uses, revoked, expires_at, is_test FROM invite_codes ORDER BY created_at",
  failures_24h: `SELECT event, outcome, attr, COUNT(*) AS count FROM trial_events
                 WHERE occurred_at > ${ISO_NOW("-24 hours")}
                   AND (event='api_rejected' OR (event='webhook_sent' AND outcome <> 'ok'))
                 GROUP BY event, outcome, attr ORDER BY count DESC LIMIT 50`,
  rejects_2d: `SELECT day, route, outcome, count FROM trial_reject_counts
               WHERE day >= strftime('%Y-%m-%d', 'now', '-1 day') ORDER BY day DESC, count DESC LIMIT 50`,
  rows: `SELECT (SELECT COUNT(*) FROM trial_students) AS trial_students, (SELECT COUNT(*) FROM trial_submissions) AS trial_submissions,
           (SELECT COUNT(*) FROM trial_events) AS trial_events, (SELECT COUNT(*) FROM trial_reads) AS trial_reads,
           (SELECT COUNT(*) FROM trial_reject_counts) AS trial_reject_counts, (SELECT COUNT(*) FROM audit_log) AS audit_log,
           (SELECT COUNT(*) FROM rate_counters) AS rate_counters`,
};
/** 確認の結果から、人が見るべき点を文にする（何もなければ空） */
export function statusAlerts(s) {
  const out = [];
  if (s.paused?.length) out.push(`全体停止中です（理由 ${s.paused[0].reason}、${s.paused[0].paused_at} から）`);
  for (const b of s.stalled ?? []) out.push(`クラス ${b.batch_id}（${b.cohort_no ?? "テスト"}期）が止まっています：${b.status} セッション${b.current_session} 期限 ${b.session_deadline_at ?? "なし"}。Cron が動いているか確かめてください`);
  for (const b of s.classes ?? []) if (b.suspended_at) out.push(`クラス ${b.batch_id} を停止中です（理由 ${b.suspend_reason}、${b.suspended_at} から）`);
  for (const t of s.students ?? []) if (t.suspended_at) out.push(`生徒 ${t.student_id} を停止中です（理由 ${t.suspend_reason}、${t.suspended_at} から）`);
  const sum = (rows, f) => rows.filter(f).reduce((a, r) => a + r.count, 0);
  const errors = sum(s.failures_24h ?? [], (r) => r.outcome === "internal_error") + sum(s.rejects_2d ?? [], (r) => r.outcome === "internal_error");
  if (errors) out.push(`内部エラー（500）が ${errors} 件あります。Workers のログで "unhandled" を探してください`);
  const hooks = sum(s.failures_24h ?? [], (r) => r.event === "webhook_sent");
  if (hooks) out.push(`通知（Webhook）の失敗が24時間で ${hooks} 件あります`);
  return out;
}
async function status(env) {
  const out = { version: appVersion(env), checked_at: new Date().toISOString() };
  for (const [key, sql] of Object.entries(STATUS_QUERIES)) out[key] = (await env.DB.prepare(sql).all()).results;
  out.alerts = statusAlerts(out);
  return json(out);
}

/** /api/admin/trial/* の振り分け。認証は呼び出し側（index.js）で済ませる */
export async function adminTrial(request, env, ctx, pathname) {
  if (!env.DB) return json({ error: "受け付けできません" }, 501);
  const rest = pathname.slice("/api/admin/trial/".length);
  if (request.method === "GET" && rest === "status") return status(env);
  if (request.method !== "POST") return json({ error: "Not Found" }, 404);
  const raw = await request.json().catch(() => ({}));
  const body = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  if (rest === "pause") return pauseAll(env, body);
  if (rest === "resume") return resumeAll(env);
  const m = rest.match(/^(students|batches)\/([A-Za-z0-9-]{1,64})\/([a-z]+)$/);
  if (!m) return json({ error: "Not Found" }, 404);
  return m[1] === "students" ? studentOp(env, ctx, m[2], m[3], body) : batchOp(env, ctx, m[2], m[3], body);
}

/** GET /api/health：版と、D1 に届くか・最新のマイグレーションまで入っているかを返す */
export async function health(env) {
  const out = { ok: true, service: "muse-gakuen", version: appVersion(env), db: "none" };
  if (env.DB) {
    try {
      // 新しいマイグレーションの列に触る。コードだけ先に出てテーブルが古いと、ここで分かる
      const row = await env.DB.prepare(
        `SELECT ${PAUSED_SQL} AS paused,
                (SELECT COUNT(suspended_at) FROM trial_students) AS a,
                (SELECT COUNT(notice_code) + COUNT(curriculum_version) FROM trial_batches) AS b,
                (SELECT COUNT(chars) FROM trial_events WHERE id < 0) AS c,
                (SELECT COUNT(items) FROM trial_reads WHERE 0) AS d`
      ).first();
      out.db = "ok";
      out.paused = Boolean(row?.paused);
    } catch (e) {
      console.error("health check failed", String(e));
      out.ok = false;
      out.db = "error";
    }
  }
  return Response.json(out, { status: out.ok ? 200 : 503 });
}
