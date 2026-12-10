import { scrubPayload } from "./scrub.js";

// ミューズ学園 Worker: API スケルトン
// 状態は D1 (env.DB)。バインドが無い環境ではサンプル応答を返す。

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
    if (url.pathname === "/") {
      return new Response("ミューズ学園 — 開発中", {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
    return new Response("Not Found", { status: 404 });
  },

  // 登校バッチ（Cron Triggers から呼ばれる想定。実装はこれから）
  async scheduled(event, env, ctx) {
    // TODO: クラス単位で授業セッションを生成し、観察と連絡帳を集約する
    console.log("school day batch:", event.cron);
  },
};
