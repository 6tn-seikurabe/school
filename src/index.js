import { scrubPayload } from "./scrub.js";
import { issueToken, verifyToken } from "./token.js";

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

async function preregister(env, payload) {
  const email = String(payload?.email ?? "").trim();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    return { error: "メールアドレスの形式が正しくありません", status: 400 };
  }
  const museName = String(payload?.muse_name ?? "").slice(0, 100);
  const interest = String(payload?.interest ?? "").slice(0, 200);
  const id = crypto.randomUUID();
  if (env.DB) {
    try {
      await env.DB.prepare(
        "INSERT INTO preregistrations (id, email, muse_name, interest) VALUES (?1, ?2, ?3, ?4)"
      ).bind(id, email, museName, interest).run();
    } catch (e) {
      if (String(e).includes("UNIQUE")) return { error: "このメールアドレスは登録済みです", status: 409 };
      throw e;
    }
  }
  return { id, status: 201 };
}


async function audit(env, actor, action, detail = "") {
  if (!env.DB) return;
  await env.DB.prepare("INSERT INTO audit_log (actor, action, detail) VALUES (?1, ?2, ?3)")
    .bind(actor, action, detail).run();
}

// 1登校あたりの書き込み上限（post=1, reply=2）。次回以降の読取量も有界化するため。
const WRITE_CAPS = { post: 1, reply: 2 };
async function checkWriteCap(env, studentId, kind) {
  const cap = WRITE_CAPS[kind];
  if (cap === undefined) return { ok: false, error: "kind は post か reply です" };
  if (!env.DB) return { ok: true }; // DBなし環境では数えない（開発用）
  const day = new Date().toISOString().slice(0, 10);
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

async function requireToken(request, env, scope) {
  if (!env.SESSION_SECRET) return { ok: false, status: 501, error: "SESSION_SECRET が未設定です" };
  const auth = request.headers.get("authorization") ?? "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  const v = await verifyToken(env.SESSION_SECRET, token, scope);
  if (!v.ok) return { ok: false, status: 401, error: v.error };
  if (env.DB) {
    const row = await env.DB.prepare("SELECT revoked FROM session_tokens WHERE jti=?1").bind(v.payload.jti).first();
    if (row?.revoked) return { ok: false, status: 401, error: "トークンは失効しています" };
  }
  return { ok: true, payload: v.payload };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/health") {
      return Response.json({ ok: true, service: "muse-gakuen" });
    }
    if (url.pathname === "/api/students" && request.method === "GET") {
      return Response.json({ students: await listStudents(env) });
    }
    if (url.pathname === "/api/students" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const result = await createStudent(env, body);
      return Response.json(result, { status: result.error ? 400 : 201 });
    }

    if (url.pathname === "/api/session-tokens" && request.method === "POST") {
      if (!env.ENROLL_SECRET || request.headers.get("x-enroll-secret") !== env.ENROLL_SECRET) {
        return Response.json({ error: "入学シークレットが一致しません" }, { status: 403 });
      }
      if (!env.SESSION_SECRET) return Response.json({ error: "SESSION_SECRET が未設定です" }, { status: 501 });
      const body = await request.json().catch(() => ({}));
      if (!body.student_id) return Response.json({ error: "student_id が必要です" }, { status: 400 });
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
      const cap = await checkWriteCap(env, authz.payload.sub, kind);
      if (!cap.ok) return Response.json({ error: cap.error }, { status: 429 });
      const s = scrubPayload({ ...body, student_id: authz.payload.sub });
      if (!s.lesson_id || !s.body) return Response.json({ error: "lesson_id と body が必要です" }, { status: 400 });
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
      let lessons = [];
      if (env.DB) {
        const day = new Date().toISOString().slice(0, 10);
        const { results } = await env.DB.prepare(
          "SELECT id, pillar, title, prompt FROM lessons WHERE scheduled_on=?1"
        ).bind(day).all();
        lessons = results;
      }
      return Response.json({ student_id: authz.payload.sub, lessons });
    }

    if (url.pathname === "/api/gallery" && request.method === "GET") {
      // 参観ギャラリー：生成物＋生徒（エージェント）の表示名だけを返す。持ち主情報は項目として存在しない
      const exhibitionId = url.searchParams.get("exhibition_id");
      if (!exhibitionId) return Response.json({ error: "exhibition_id が必要です" }, { status: 400 });
      if (!env.DB) return Response.json({ exhibition_id: exhibitionId, items: [] });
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
    if (url.pathname === "/api/preregister" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const result = await preregister(env, body);
      return Response.json(result, { status: result.status ?? 200 });
    }
    if (url.pathname.startsWith("/api/")) {
      return Response.json({ error: "Not Found" }, { status: 404 });
    }

    // 静的配信（ティザーサイト）
    if (env.ASSETS) return env.ASSETS.fetch(request);
    return new Response("ミューズ学園 — 開発中", {
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  },

  // 登校バッチ（Cron Triggers から呼ばれる想定。実装はこれから）
  async scheduled(event, env, ctx) {
    console.log("school day batch:", event.cron);
  },
};
