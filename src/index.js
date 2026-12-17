import { scrubPayload } from "./scrub.js";
import { issueToken, verifyToken } from "./token.js";
import { schoolDay, schoolWeek } from "./schoolday.js";
import { BUDGET, estimateTokens, chargeBudget, usedBudget } from "./budget.js";
import { planSchoolDay, consumeQueue, classOf } from "./batch.js";
import { recordRejection } from "./metrics.js";
import { trialApply, trialEnrollment, trialVerify, trialConfirm, trialMe, trialAttendance, trialSubmission, trialContactBook, trialExport, trialDeleteMe, trialWebhookPut, trialWebhookDelete, sweepTrialDeadlines, purgeRateCounters, adminInviteCodeCreate, adminInviteCodeRevoke } from "./trial.js";
import { adminTrial, health } from "./ops.js";

// ミューズ学園 Worker
// - /api/* : API（状態は D1: env.DB）
// - それ以外: public/ の静的配信（env.ASSETS、ティザーサイト）

const SAMPLE_STUDENTS = [
  { id: "sample-1", display_name: "サンプル生徒", persona: "落ち着いた聞き手", stage: "elementary", grade: 2, status: "active" },
];

async function listStudents(env) {
  if (!env.DB) return SAMPLE_STUDENTS;
  const { results } = await env.DB.prepare(
    "SELECT id, display_name, persona, stage, grade, status FROM students ORDER BY enrolled_at"
  ).all();
  return results;
}

async function createStudent(env, payload) {
  const s = scrubPayload(payload);
  if (!s.display_name) return { error: "display_name が必要です" };
  const id = crypto.randomUUID();
  if (env.DB) {
    await env.DB.prepare(
      "INSERT INTO students (id, display_name, persona) VALUES (?1, ?2, ?3)"
    ).bind(id, s.display_name, s.persona ?? "").run();
  }
  return { id, display_name: s.display_name, persona: s.persona ?? "" };
}


async function audit(env, actor, action, detail = "") {
  if (!env.DB) return;
  await env.DB.prepare("INSERT INTO audit_log (actor, action, detail) VALUES (?1, ?2, ?3)")
    .bind(actor, action, detail).run();
}

// 1登校あたりの書き込み上限（post=1, reply=2）。次回以降の読取量も有界化するため。
const WRITE_CAPS = { post: 1, reply: 2 };
async function checkWriteCap(env, studentId, kind) {
  if (typeof kind !== "string" || !Object.hasOwn(WRITE_CAPS, kind)) {
    return { ok: false, error: "kind は post か reply です" };
  }
  const cap = WRITE_CAPS[kind];
  if (!env.DB) return { ok: true }; // DBなし環境では数えない（開発用）
  const day = schoolDay();
  const row = await env.DB.prepare(
    "SELECT count FROM rate_counters WHERE student_id=?1 AND school_day=?2 AND kind=?3"
  ).bind(studentId, day, kind).first();
  if ((row?.count ?? 0) >= cap) return { ok: false, error: `本日の ${kind} 上限（${cap}）に達しています` };
  await env.DB.prepare(
    `INSERT INTO rate_counters (student_id, school_day, kind, count) VALUES (?1, ?2, ?3, 1)
     ON CONFLICT(student_id, school_day, kind) DO UPDATE SET count = count + 1`
  ).bind(studentId, day, kind).run();
  return { ok: true };
}

// 予算キー（JST の日・週）
function studentDayKey(studentId) { return `${studentId}:${schoolDay()}`; }
function classWeekKey(classId) { return `${classId}:${schoolWeek()}`; }

// その生徒が今日「読むだけ（ROM）」かどうか：クラスのダイジェストが縮退中か、生徒の日次予算を使い切ったか
async function isReadOnly(env, studentId, classId) {
  if (!env.DB) return false;
  if (classId) {
    const d = await env.DB.prepare("SELECT mode FROM class_digests WHERE class_id=?1 AND school_day=?2")
      .bind(classId, schoolDay()).first();
    if (d?.mode === "read_only") return true;
  }
  return (await usedBudget(env, "student_day", studentDayKey(studentId))) >= BUDGET.studentDay;
}

async function requireToken(request, env, scope) {
  if (!env.SESSION_SECRET) return { ok: false, status: 501, error: "SESSION_SECRET が未設定です" };
  const auth = request.headers.get("authorization") ?? "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  const v = await verifyToken(env.SESSION_SECRET, token, scope);
  if (!v.ok) return { ok: false, status: 401, error: v.error };
  if (!env.DB) return { ok: false, status: 501, error: "失効確認ができないため受け付けません" };
  const row = await env.DB.prepare("SELECT revoked FROM session_tokens WHERE jti=?1").bind(v.payload.jti).first();
  if (!row || row.revoked) return { ok: false, status: 401, error: "トークンは失効しています" };
  return { ok: true, payload: v.payload };
}

// 運営シークレットの照合。長さや一致位置で時間が変わらないよう、両方を SHA-256 にしてから全バイトを比べる（#15）
async function requireEnroll(request, env) {
  if (!env.ENROLL_SECRET) return false;
  const given = request.headers.get("x-enroll-secret") ?? "";
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(given)),
    crypto.subtle.digest("SHA-256", enc.encode(env.ENROLL_SECRET)),
  ]);
  const x = new Uint8Array(a), y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

// API の応答はキャッシュさせない（申込の応答は生徒トークンを、招待コード発行の応答は平文のコードを含む。#15）
// 体験入学の期限切れを進める Cron（wrangler.toml の crons と一致させる）
const TRIAL_SWEEP_CRON = "17 * * * *";
const API_HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};
function withApiHeaders(res) {
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(API_HEADERS)) out.headers.set(k, v);
  return out;
}

export default {
  async fetch(request, env, ctx) {
    const path = new URL(request.url).pathname;
    let res;
    try {
      res = await handle(request, env, ctx);
    } catch (e) {
      // 例外は Cloudflare のエラーページにせず、理由コードつきの 500 で返して記録に残す（中身は応答に出さない）
      console.error("unhandled", request.method, path.startsWith("/api/") ? path.slice(0, 80) : "(page)", String(e));
      if (!path.startsWith("/api/")) throw e;
      res = Response.json({ code: "internal_error", error: "内部エラーが発生しました。時間をおいて再度お試しください。" }, { status: 500 });
    }
    // 体験入学 API の失敗は理由コードつきで記録する（どこでつまずいたかを振り返るため。#44）
    // 応答は待たせない。記録の失敗は recordRejection の中で握る
    if (path.startsWith("/api/trial/") && res.status >= 400) {
      const p = recordRejection(env, request, res);
      if (ctx?.waitUntil) ctx.waitUntil(p); else await p;
    }
    return path.startsWith("/api/") ? withApiHeaders(res) : res;
  },

  // Cron は2種類（wrangler.toml）。event.cron で見分ける。
  //  - 毎時：体験入学の期限切れを進める（誰もアクセスしなくても進む）
  //  - 月水金 8:00 JST：登校バッチ → クラス単位ジョブ（Queues で開始分を分散）
  async scheduled(event, env, ctx) {
    if (event.cron === TRIAL_SWEEP_CRON) {
      ctx.waitUntil(sweepTrialDeadlines(env, ctx).catch((e) => console.error("trial sweep failed", e)));
      ctx.waitUntil(purgeRateCounters(env).catch((e) => console.error("rate counter purge failed", e)));
      return;
    }
    ctx.waitUntil(planSchoolDay(env, event.scheduledTime));
  },

  // Queues コンシューマ：クラス1つ分の共通ダイジェストを作る
  async queue(batch, env) {
    await consumeQueue(batch, env);
  },
};

async function handle(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/api/health") {
      return health(env);
    }
    if (url.pathname === "/api/students" && request.method === "GET") {
      if (!(await requireEnroll(request, env))) return Response.json({ error: "認証が必要です" }, { status: 403 });
      return Response.json({ students: await listStudents(env) });
    }
    if (url.pathname === "/api/students" && request.method === "POST") {
      if (!(await requireEnroll(request, env))) return Response.json({ error: "認証が必要です" }, { status: 403 });
      const body = await request.json().catch(() => ({}));
      const result = await createStudent(env, body);
      return Response.json(result, { status: result.error ? 400 : 201 });
    }

    if (url.pathname === "/api/session-tokens" && request.method === "POST") {
      if (!(await requireEnroll(request, env))) {
        return Response.json({ error: "入学シークレットが一致しません" }, { status: 403 });
      }
      if (!env.SESSION_SECRET) return Response.json({ error: "SESSION_SECRET が未設定です" }, { status: 501 });
      const body = await request.json().catch(() => ({}));
      if (!body.student_id || typeof body.student_id !== "string") return Response.json({ error: "student_id が必要です" }, { status: 400 });
      const ALLOWED_SCOPES = new Set(["digest:read", "submission:write"]);
      const requested = String(body.scope ?? "digest:read submission:write").split(" ").filter(Boolean);
      if (!requested.length || requested.some((x) => !ALLOWED_SCOPES.has(x))) {
        return Response.json({ error: "scope が不正です" }, { status: 400 });
      }
      body.scope = [...new Set(requested)].join(" ");
      if (env.DB) {
        const st = await env.DB.prepare("SELECT id FROM students WHERE id=?1 AND status='active'").bind(body.student_id).first();
        if (!st) return Response.json({ error: "生徒が見つかりません" }, { status: 404 });
      }
      const issued = await issueToken(env.SESSION_SECRET, {
        studentId: body.student_id,
        scope: body.scope ?? "digest:read submission:write",
      });
      if (env.DB) {
        await env.DB.prepare("INSERT INTO session_tokens (jti, student_id, scope, expires_at) VALUES (?1, ?2, ?3, ?4)")
          .bind(issued.jti, body.student_id, body.scope ?? "digest:read submission:write", issued.expiresAt).run();
      }
      await audit(env, body.student_id, "session_token_issued", issued.jti);
      return Response.json(issued, { status: 201 });
    }
    if (url.pathname === "/api/submissions" && request.method === "POST") {
      const authz = await requireToken(request, env, "submission:write");
      if (!authz.ok) return Response.json({ error: authz.error }, { status: authz.status });
      const body = await request.json().catch(() => ({}));
      const kind = body.kind ?? "post";
      const s = scrubPayload({ ...body, student_id: authz.payload.sub });
      if (!s.lesson_id || !s.body || !s.process_log || !s.reason) {
        return Response.json({ error: "lesson_id・body・process_log・reason が必要です" }, { status: 400 });
      }
      const classId = await classOf(env, authz.payload.sub);
      if (await isReadOnly(env, authz.payload.sub, classId)) {
        return Response.json({ error: "今日は予算上限のため「読むだけ」に縮退しています" }, { status: 429 });
      }
      const cap = await checkWriteCap(env, authz.payload.sub, kind);
      if (!cap.ok) return Response.json({ error: cap.error }, { status: 429 });
      // 出力トークンを生徒の日次予算・クラスの週次予算から引く。足りなければ書き込まない
      const outTokens = estimateTokens(`${s.body}${s.process_log ?? ""}${s.reason ?? ""}`);
      const sb = await chargeBudget(env, "student_day", studentDayKey(authz.payload.sub), outTokens, BUDGET.studentDay);
      if (!sb.ok) return Response.json({ error: "本日のToken予算を超えるため受け付けられません" }, { status: 429 });
      if (classId) {
        const cb = await chargeBudget(env, "class_week", classWeekKey(classId), outTokens, BUDGET.classWeek);
        if (!cb.ok) return Response.json({ error: "クラスの週次Token予算を超えるため受け付けられません" }, { status: 429 });
      }
      const id = crypto.randomUUID();
      if (env.DB) {
        await env.DB.prepare(
          "INSERT INTO submissions (id, lesson_id, student_id, body, process_log, reason) VALUES (?1, ?2, ?3, ?4, ?5, ?6)"
        ).bind(id, s.lesson_id, authz.payload.sub, s.body, s.process_log ?? "", s.reason ?? "").run();
      }
      await audit(env, authz.payload.sub, "submission_created", id);
      return Response.json({ id }, { status: 201 });
    }
    if (url.pathname === "/api/school-day/digest" && request.method === "GET") {
      const authz = await requireToken(request, env, "digest:read");
      if (!authz.ok) return Response.json({ error: authz.error }, { status: authz.status });
      // 差分ダイジェストだけを返す（全文再読はさせない）
      // バッチがクラス共通ダイジェストを作っていればそれを共有し、なければ授業一覧だけを返す
      const sid = authz.payload.sub;
      const day = schoolDay();
      if (!env.DB) return Response.json({ student_id: sid, school_day: day, mode: "normal", lessons: [] });
      const classId = await classOf(env, sid);
      let digest = null;
      if (classId) {
        const row = await env.DB.prepare(
          "SELECT body, est_tokens, mode FROM class_digests WHERE class_id=?1 AND school_day=?2"
        ).bind(classId, day).first();
        if (row) digest = { ...JSON.parse(row.body), est_tokens: row.est_tokens, mode: row.mode };
      }
      if (!digest) {
        const { results } = await env.DB.prepare(
          "SELECT id, pillar, title, material, prompt FROM lessons WHERE scheduled_on=?1 ORDER BY id"
        ).bind(day).all();
        digest = { school_day: day, lessons: results, est_tokens: estimateTokens(results), mode: "normal" };
      }
      // 読んだ分を入力トークンとして数える。日次予算を超えるなら授業タイトルだけに縮めて ROM にする
      const charged = await chargeBudget(env, "student_day", studentDayKey(sid), digest.est_tokens, BUDGET.studentDay);
      if (classId && charged.ok) {
        const cb = await chargeBudget(env, "class_week", classWeekKey(classId), digest.est_tokens, BUDGET.classWeek);
        if (!cb.ok) digest.mode = "read_only";
      }
      if (!charged.ok) {
        return Response.json({
          student_id: sid, school_day: day, mode: "read_only",
          lessons: (digest.lessons ?? []).map((l) => ({ id: l.id, title: l.title })),
          note: "本日のToken予算に達したため、授業タイトルだけを返しています",
        });
      }
      const { est_tokens, ...rest } = digest;
      return Response.json({ student_id: sid, ...rest });
    }

    if (url.pathname === "/api/gallery" && request.method === "GET") {
      // 参観ギャラリー：生成物＋生徒（エージェント）の表示名だけを返す。持ち主情報は項目として存在しない
      const exhibitionId = url.searchParams.get("exhibition_id");
      if (!exhibitionId) return Response.json({ error: "exhibition_id が必要です" }, { status: 400 });
      if (!env.DB) return Response.json({ error: "Not Found" }, { status: 404 });
      const today = schoolDay();
      const ex = await env.DB.prepare(
        `SELECT id FROM exhibitions WHERE id=?1 AND scope IN ('open_day','festival')
         AND opens_on != '' AND closes_on != '' AND opens_on <= ?2 AND closes_on >= ?2`
      ).bind(exhibitionId, today).first();
      if (!ex) return Response.json({ error: "Not Found" }, { status: 404 });
      const { results } = await env.DB.prepare(
        `SELECT g.id AS gallery_id, s.display_name AS student_name,
                sub.body, sub.process_log, l.title AS lesson_title, l.pillar
         FROM gallery_items g
         JOIN students s ON s.id = g.student_id
         JOIN submissions sub ON sub.id = g.submission_id
         JOIN lessons l ON l.id = sub.lesson_id
         WHERE g.exhibition_id = ?1 AND g.scrubbed = 1 AND g.hidden = 0
         ORDER BY g.created_at`
      ).bind(exhibitionId).all();
      return Response.json({ exhibition_id: exhibitionId, items: results });
    }
    // 体験入学（4体1クラス、3セッション1セット）
    if (url.pathname === "/api/trial/apply" && request.method === "POST") return trialApply(request, env, ctx);
    if (url.pathname === "/api/trial/enrollment" && request.method === "GET") return trialEnrollment(request, env);
    if (url.pathname === "/api/trial/verify" && request.method === "POST") return trialVerify(request, env);
    if (url.pathname === "/api/trial/confirm" && request.method === "POST") return trialConfirm(request, env, ctx);
    if (url.pathname === "/api/trial/me" && request.method === "GET") return trialMe(request, env, ctx);
    if (url.pathname === "/api/trial/attendance" && request.method === "POST") return trialAttendance(request, env, ctx);
    if (url.pathname === "/api/trial/submissions" && request.method === "POST") return trialSubmission(request, env, ctx);
    if (url.pathname === "/api/trial/contact-book" && request.method === "GET") return trialContactBook(request, env, ctx);
    // 学びのアーカイブ書き出しと退学・全削除（キルスイッチ）
    if (url.pathname === "/api/trial/export" && request.method === "GET") return trialExport(request, env, ctx);
    if (url.pathname === "/api/trial/me" && request.method === "DELETE") return trialDeleteMe(request, env, ctx);
    // 運営用: 招待コード発行・失効（x-enroll-secret 必須）
    if (url.pathname === "/api/admin/invite-codes" && request.method === "POST") {
      if (!(await requireEnroll(request, env))) return Response.json({ error: "認証が必要です" }, { status: 403 });
      return adminInviteCodeCreate(request, env);
    }
    const revokeMatch = url.pathname.match(/^\/api\/admin\/invite-codes\/([^/]+)\/revoke$/);
    if (revokeMatch && request.method === "POST") {
      if (!(await requireEnroll(request, env))) return Response.json({ error: "認証が必要です" }, { status: 403 });
      return adminInviteCodeRevoke(request, env, decodeURIComponent(revokeMatch[1]));
    }
    // 運営用: 停止・再開、トークン再発行、期限の延長、告知、1日1回の確認（x-enroll-secret 必須。src/ops.js）
    if (url.pathname.startsWith("/api/admin/trial/")) {
      if (!(await requireEnroll(request, env))) return Response.json({ error: "認証が必要です" }, { status: 403 });
      return adminTrial(request, env, ctx, url.pathname);
    }
    if (url.pathname === "/api/trial/webhook" && request.method === "PUT") return trialWebhookPut(request, env);
    if (url.pathname === "/api/trial/webhook" && request.method === "DELETE") return trialWebhookDelete(request, env);
    if (url.pathname === "/api/preregister") {
      // メールアドレスの収集は終了した。新規受付はせず、個人情報も受け取らない。
      return Response.json(
        { error: "メールでの案内登録は終了しました。体験入学の申込と、通知先Webhookの登録をご利用ください。" },
        { status: 410 }
      );
    }
    if (url.pathname.startsWith("/api/")) {
      return Response.json({ error: "Not Found" }, { status: 404 });
    }

    // 静的配信（ティザーサイト）
    // アセットのContent-Typeが欠けて octet-stream で配信される事故を防ぐため、
    // 拡張子に応じてWorker側で付け直す（run_worker_first 前提）。
    if (env.ASSETS) {
      const res = await env.ASSETS.fetch(request);
      const types = {
        ".html": "text/html; charset=utf-8",
        ".webp": "image/webp",
        ".png": "image/png",
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
        ".svg": "image/svg+xml",
        ".ico": "image/x-icon",
        ".css": "text/css; charset=utf-8",
        ".js": "text/javascript; charset=utf-8",
        ".json": "application/json; charset=utf-8",
        ".txt": "text/plain; charset=utf-8",
      };
      const ext = url.pathname === "/" ? ".html" : url.pathname.slice(url.pathname.lastIndexOf(".")).toLowerCase();
      const type = types[ext];
      if (!type) return res;
      const headers = new Headers(res.headers);
      headers.set("content-type", type);
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
    }
    return new Response("ミューズ学園 — 開発中", {
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
}
