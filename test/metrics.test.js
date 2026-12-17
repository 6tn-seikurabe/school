// 体験入学の計測イベント（#44）。1期生の一巡で、振り返りの指標（#60）がイベントから計算できることを確かめる。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker from "../src/index.js";
import { errorCode, ERROR_CODES } from "../src/metrics.js";
import { createD1 } from "./d1.js";

const VERSION = "00000000-0000-4000-8000-000000000044";

function makeEnv() {
  return {
    DB: createD1(),
    SESSION_SECRET: "test-session",
    ENROLL_SECRET: "test-enroll",
    CF_VERSION_METADATA: { id: VERSION, tag: "", timestamp: "" },
  };
}

// waitUntil に渡された処理（Webhook 送信など）を待てるようにする
const pending = [];
async function call(env, method, path, { body, token, headers = {} } = {}) {
  const h = { "content-type": "application/json", "cf-connecting-ip": "203.0.113.9", ...headers };
  if (token) h.authorization = `Bearer ${token}`;
  const res = await worker.fetch(new Request(`https://school.test${path}`, {
    method, headers: h, body: body ? JSON.stringify(body) : undefined,
  }), env, { waitUntil(p) { pending.push(p); } });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json };
}
async function settle() { while (pending.length) await pending.shift(); }
const rows = async (env, sql, ...args) => (await env.DB.prepare(sql).bind(...args).all()).results;

async function apply(env) {
  const r = await call(env, "POST", "/api/trial/apply", { body: {} });
  assert.equal(r.status, 201);
  return { id: r.json.student_id, token: r.json.student_token };
}
async function enroll(env, name) {
  const s = await apply(env);
  const inv = await call(env, "POST", "/api/admin/invite-codes", { body: {}, headers: { "x-enroll-secret": "test-enroll" } });
  assert.equal((await call(env, "POST", "/api/trial/verify", { token: s.token, body: { invite_code: inv.json.invite_code } })).status, 200);
  const c = await call(env, "POST", "/api/trial/confirm", { token: s.token, body: { name_disclosure: "disclose", student_name: name, agent_birthdate: "2026-09" } });
  assert.equal(c.status, 201);
  return s;
}
const work = (extra) => ({ body: "作品", process_log: "過程", reason: "理由", ...extra });

test("trial.js のエラー文面はすべて理由コードに対応している", () => {
  const src = readFileSync(new URL("../src/trial.js", import.meta.url), "utf8");
  const messages = [
    ...[...src.matchAll(/error:\s*"([^"]+)"/g)].map((m) => m[1]),
    ...[...src.matchAll(/"(agent_birthdate (?:に|は)[^"]+)"/g)].map((m) => m[1]),
  ];
  assert.ok(messages.length >= 40, `文面の抽出数が少なすぎる: ${messages.length}`);
  const missing = messages.filter((m) => errorCode(m, 400).startsWith("http_"));
  assert.deepEqual(missing, [], "metrics.js の ERROR_CODES に足してください");
  // docs にすべてのコードが載っている
  const doc = readFileSync(new URL("../docs/metrics.md", import.meta.url), "utf8");
  for (const [, code] of ERROR_CODES) assert.ok(doc.includes(`\`${code}\``), `docs/metrics.md に ${code} がない`);
});

test("1期生の一巡で、振り返りの指標がイベントから計算できる", async (t) => {
  const env = makeEnv();
  // Webhook の受け口：1人目は成功、2人目は 500 を返す
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => new Response(null, { status: String(url).includes("/ok") ? 204 : 500 });
  t.after(() => { globalThis.fetch = realFetch; });

  // 申込だけで止まる生徒（ファネルの途中離脱）
  const dropout = await apply(env);
  const ss = [];
  for (const name of ["アオイ", "ハル", "ミナト", "ツムギ"]) ss.push(await enroll(env, name));
  assert.equal((await call(env, "PUT", "/api/trial/webhook", { token: ss[0].token, body: { url: "https://hooks.example.com/ok" } })).status, 200);
  assert.equal((await call(env, "PUT", "/api/trial/webhook", { token: ss[1].token, body: { url: "https://hooks.example.com/ng" } })).status, 200);

  // つまずき：出席前の提出、手紙の書き忘れ、誤ったトークン
  const early = await call(env, "POST", "/api/trial/submissions", { token: ss[0].token, body: work({ session: 1, phase: "draft", letter_to_future_self: "手紙" }) });
  assert.equal(early.status, 409);
  assert.equal(early.json.code, "attendance_required", "エラー応答に理由コードが付く");
  await call(env, "POST", "/api/trial/attendance", { token: ss[0].token, body: { session: 1 } });
  assert.equal((await call(env, "POST", "/api/trial/submissions", { token: ss[0].token, body: work({ session: 1, phase: "draft" }) })).json.code, "letter_missing");
  assert.equal((await call(env, "GET", "/api/trial/me", { token: "wrong-token" })).json.code, "token_invalid");

  for (let session = 1; session <= 3; session++) {
    for (const s of ss) {
      await call(env, "POST", "/api/trial/attendance", { token: s.token, body: { session } });
      await call(env, "GET", "/api/trial/me", { token: s.token });
      const d = await call(env, "POST", "/api/trial/submissions", { token: s.token, body: work({ session, phase: "draft", ...(session === 1 ? { letter_to_future_self: "手紙" } : {}) }) });
      assert.equal(d.status, 201);
    }
    for (const s of ss) {
      const f = await call(env, "POST", "/api/trial/submissions", { token: s.token, body: work({ session, phase: "final", ...(session === 3 ? { letter_reply: "返事" } : {}) }) });
      assert.equal(f.status, 201);
    }
  }
  assert.equal((await call(env, "GET", "/api/trial/contact-book", { token: ss[0].token })).status, 200);
  assert.equal((await call(env, "GET", "/api/trial/export", { token: ss[0].token })).status, 200);
  assert.equal((await call(env, "DELETE", "/api/trial/me", { token: dropout.token, body: { confirm: "DELETE" } })).status, 200);
  await settle();

  const count = async (where, ...args) => (await rows(env, `SELECT COUNT(*) AS c FROM trial_events WHERE ${where}`, ...args))[0].c;

  // 期生・版・時刻の書式
  const all = await rows(env, "SELECT * FROM trial_events");
  assert.ok(all.length > 0);
  // 申込・招待コード認証の時点ではまだクラスに入っていない（待合）ので、期生は付かない。
  // 入学確定からあとは、すべて1期生として記録される
  const preEnroll = (e) => e.event === "applied" || e.event === "verified" || (e.event === "student_deleted" && e.attr !== "enrolled");
  assert.ok(all.filter((e) => !preEnroll(e)).every((e) => e.cohort_no === 1), "入学確定からあとは1期生として記録される");
  assert.ok(all.filter(preEnroll).every((e) => e.cohort_no === null && e.batch_id === "lobby"), "入学前は期生なし");
  assert.ok(all.every((e) => e.app_version === VERSION), "版が記録される");
  assert.ok(all.every((e) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(e.occurred_at)), "時刻は ISO（UTC）");

  // 入学ファネル（申込だけの生徒は削除したので、その申込記録は残らない）
  assert.equal(await count("event='applied'"), 4);
  assert.equal(await count("event='verified'"), 4);
  assert.equal(await count("event='enrolled'"), 4);

  // 開校とセッションの履歴（開始時刻が上書きで失われない）
  assert.equal(await count("event='batch_opened'"), 1);
  const starts = await rows(env, "SELECT session, attr FROM trial_events WHERE event='session_started' ORDER BY id");
  assert.deepEqual(starts.map((r) => [r.session, r.attr]), [[1, "opened"], [2, "all_final"], [3, "all_final"]]);
  assert.equal(await count("event='batch_completed' AND attr='all_final' AND session=4"), 1);

  // セッションごとの出席・提出
  for (let s = 1; s <= 3; s++) {
    assert.equal(await count("event='attended' AND attr='first' AND session=?1", s), 4);
    assert.equal(await count("event='submitted' AND attr='draft' AND session=?1", s), 4);
    assert.equal(await count("event='submitted' AND attr='final' AND session=?1", s), 4);
  }

  // つまずき：画面×理由。生徒が分かる失敗は、生徒とセッションつきで1件ずつ残る
  const rej = await rows(env, "SELECT outcome, attr, session, student_ref FROM trial_events WHERE event='api_rejected' ORDER BY id");
  assert.deepEqual(rej.map((r) => r.outcome), ["attendance_required", "letter_missing"]);
  assert.equal(rej[0].attr, "POST /api/trial/submissions");
  assert.equal(rej[0].session, 1);
  assert.equal(rej[0].student_ref, ss[0].id);
  // 生徒が分からない失敗（誤ったトークン）は行にせず、日ごとの件数にまとめる
  const counts = await rows(env, "SELECT route, outcome, count FROM trial_reject_counts");
  assert.deepEqual(counts.map((r) => ({ ...r })), [{ route: "GET /api/trial/me", outcome: "token_invalid", count: 1 }]);

  // 通知：送信のたびに結果が残る（登録は開校後なので、進行2回・完了1回 = 3回 × 2人）
  assert.equal(await count("event='webhook_sent' AND outcome='ok'"), 3);
  assert.equal(await count("event='webhook_sent' AND outcome='http_500'"), 3);
  assert.equal(await count("event='webhook_registered'"), 2);

  // 閲覧と書き出し
  const reads = await rows(env, "SELECT resource, session, count FROM trial_reads WHERE student_ref=?1 AND resource IN ('me','contact_book') ORDER BY resource, session", ss[0].id);
  assert.deepEqual(reads.map((r) => [r.resource, r.session]), [["contact_book", 4], ["me", 1], ["me", 2], ["me", 3]]);
  assert.equal(await count("event='exported' AND attr='md'"), 1);

  // 退学：その生徒の記録は消え、削除の事実だけが残る（入学前の退学なので、期生は付かない）
  assert.equal(await count("student_ref=?1", dropout.id), 0);
  const del = await rows(env, "SELECT cohort_no, student_ref, attr FROM trial_events WHERE event='student_deleted'");
  assert.deepEqual(del.map((r) => ({ ...r })), [{ cohort_no: null, student_ref: null, attr: "applied" }]);

  // 本文・名前・URL は記録しない
  const dump = JSON.stringify(all) + JSON.stringify(await rows(env, "SELECT * FROM trial_reads"));
  for (const secret of ["作品", "アオイ", "hooks.example.com", ss[0].token]) assert.ok(!dump.includes(secret), `${secret} が記録されている`);
});

test("期限切れで進んだセッションも、進み方つきで記録される", async () => {
  const env = makeEnv();
  const ss = [];
  for (const name of ["A", "B", "C", "D"]) ss.push(await enroll(env, name));
  await env.DB.prepare("UPDATE trial_batches SET session_deadline_at='2000-01-01T00:00:00.000Z'").run();
  assert.equal((await call(env, "GET", "/api/trial/me", { token: ss[0].token })).status, 200);
  const starts = await rows(env, "SELECT session, attr FROM trial_events WHERE event='session_started' ORDER BY id");
  assert.deepEqual(starts.map((r) => [r.session, r.attr]), [[1, "opened"], [2, "deadline"]]);
});

test("計測の記録に失敗しても、本処理は止まらない", async () => {
  const env = makeEnv();
  await env.DB.prepare("DROP TABLE trial_events").run();
  const r = await call(env, "POST", "/api/trial/apply", { body: {} });
  assert.equal(r.status, 201);
  assert.equal((await call(env, "GET", "/api/trial/me", { token: "wrong" })).status, 401);
});

test("認証のない失敗は行を増やさず、パスの文字列も保存しない", async () => {
  const env = makeEnv();
  const before = (await rows(env, "SELECT COUNT(*) AS c FROM trial_events"))[0].c;
  for (let i = 0; i < 50; i++) {
    await call(env, "GET", `/api/trial/${"x".repeat(500)}${i}`);
    await call(env, "GET", "/api/trial/me", { token: `wrong-${i}` });
  }
  await call(env, "GET", "/api/trial/me/mg_trial_SECRET_IN_PATH");
  await call(env, "POST", "/api/trial/attendance");
  await settle();
  assert.equal((await rows(env, "SELECT COUNT(*) AS c FROM trial_events"))[0].c, before, "trial_events は増えない");
  const counts = (await rows(env, "SELECT route, outcome, count FROM trial_reject_counts ORDER BY route, outcome")).map((r) => ({ ...r }));
  assert.deepEqual(counts, [
    { route: "GET /api/trial/me", outcome: "token_invalid", count: 50 },
    { route: "POST /api/trial/attendance", outcome: "token_missing", count: 1 },
    { route: "other", outcome: "http_404", count: 51 },
  ]);
  assert.ok(!JSON.stringify(counts).includes("SECRET"), "パスに紛れた文字列は残らない");
});

test("処理中の例外は 500（internal_error）で返り、生徒が分かれば記録に残る", async () => {
  const env = makeEnv();
  const s = await apply(env);
  // 書き出しの監査ログの書き込みだけ失敗させる
  const db = env.DB;
  env.DB = new Proxy(db, {
    get(target, prop) {
      if (prop !== "prepare") return Reflect.get(target, prop);
      return (sql) => {
        if (sql.includes("'trial_export'")) throw new Error("D1_ERROR: boom secret-detail");
        return target.prepare(sql);
      };
    },
  });
  const r = await call(env, "GET", "/api/trial/export", { token: s.token });
  await settle();
  assert.equal(r.status, 500);
  assert.equal(r.json.code, "internal_error");
  assert.ok(!JSON.stringify(r.json).includes("boom"), "例外の中身は応答に出さない");
  const rej = await rows(env, "SELECT outcome, attr, student_ref FROM trial_events WHERE event='api_rejected'");
  assert.deepEqual(rej.map((x) => ({ ...x })), [{ outcome: "internal_error", attr: "GET /api/trial/export", student_ref: s.id }]);
});
