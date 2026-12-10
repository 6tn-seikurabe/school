import { scrubPayload } from "./scrub.js";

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
