// セッションの期限（#64、#65）。
//  - 前のセッションのつもりの出席・提出が、黙って次のセッションに入らない
//  - 誰もアクセスしなくても、毎時の Cron で期限切れが進み、修了する
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker from "../src/index.js";
import { createD1, fakeQueue } from "./d1.js";

const HOURLY = "17 * * * *";
const SCHOOL = "0 23 * * SUN,TUE,THU";
const PAST = "2000-01-01T00:00:00.000Z";
const makeEnv = () => ({ DB: createD1(), SESSION_SECRET: "test-session", ENROLL_SECRET: "test-enroll" });

const pending = [];
const ctx = { waitUntil(p) { pending.push(p); } };
async function settle() { while (pending.length) await pending.shift(); }
async function call(env, method, path, { body, token, headers = {} } = {}) {
  const h = { "content-type": "application/json", "cf-connecting-ip": "203.0.113.9", ...headers };
  if (token) h.authorization = `Bearer ${token}`;
  const res = await worker.fetch(new Request(`https://school.test${path}`, {
    method, headers: h, body: body ? JSON.stringify(body) : undefined,
  }), env, ctx);
  return { status: res.status, json: await res.json().catch(() => null) };
}
const q = (env, sql, ...args) => env.DB.raw.prepare(sql).all(...args).map((r) => ({ ...r }));
const cron = async (env, name = HOURLY) => { await worker.scheduled({ cron: name, scheduledTime: Date.now() }, env, ctx); await settle(); };
const expire = (env) => env.DB.raw.prepare("UPDATE trial_batches SET session_deadline_at=? WHERE status='ready'").run(PAST);
const batch = (env) => q(env, "SELECT status, current_session, session_started_at, session_deadline_at FROM trial_batches WHERE id <> 'lobby'")[0];

async function enroll(env, name) {
  const a = await call(env, "POST", "/api/trial/apply", { body: {} });
  const s = { id: a.json.student_id, token: a.json.student_token };
  const inv = await call(env, "POST", "/api/admin/invite-codes", { body: {}, headers: { "x-enroll-secret": "test-enroll" } });
  assert.equal((await call(env, "POST", "/api/trial/verify", { token: s.token, body: { invite_code: inv.json.invite_code } })).status, 200);
  assert.equal((await call(env, "POST", "/api/trial/confirm", { token: s.token, body: { name_disclosure: "disclose", student_name: name, agent_birthdate: "2026-09" } })).status, 201);
  return s;
}
async function openClass(env) {
  const ss = [];
  for (const name of ["あお", "そら", "うみ", "もり"]) ss.push(await enroll(env, name));
  return ss;
}
const work = (extra) => ({ body: "ごん狐で心に残った一行は…", process_log: "過程", reason: "理由", ...extra });
const attend = (env, s, session) => call(env, "POST", "/api/trial/attendance", { token: s.token, body: session === undefined ? undefined : { session } });
const submit = (env, s, extra) => call(env, "POST", "/api/trial/submissions", { token: s.token, body: work(extra) });
async function finish(env, students, session) {
  for (const s of students) {
    assert.equal((await attend(env, s, session)).status, 200);
    assert.equal((await submit(env, s, { session, phase: "draft", ...(session === 1 ? { letter_to_future_self: "手紙" } : {}) })).status, 201);
    assert.equal((await submit(env, s, { session, phase: "final", ...(session === 3 ? { letter_reply: "返事" } : {}) })).status, 201);
  }
}

test("#64 期限をまたいだ出席・提出は、次のセッションに入らず 409（session_changed）になる", async () => {
  const env = makeEnv();
  const [a] = await openClass(env);
  const me = await call(env, "GET", "/api/trial/me", { token: a.token });
  assert.equal(me.json.current_session.session, 1);
  assert.match(me.json.current_session.deadline_note, /session/);
  assert.equal((await attend(env, a, 1)).status, 200);

  // /me を見たあとに期限が過ぎる。このリクエストの中でセッション2へ進むが、書き込まない
  expire(env);
  const late = await submit(env, a, { session: 1, phase: "draft", letter_to_future_self: "3回目の自分へ" });
  assert.equal(late.status, 409);
  assert.equal(late.json.code, "session_changed");
  assert.equal(late.json.current_session, 2);
  assert.equal(late.json.requested_session, 1);
  assert.ok(late.json.session_deadline_at > new Date().toISOString(), "新しい期限が分かる");
  assert.equal(batch(env).current_session, 2);
  assert.deepEqual(q(env, "SELECT session FROM trial_submissions"), [], "国語の下書きが図画に入っていない");

  // すでに進んだあと（Cron が先に進めた場合と同じ）に、前のセッション宛てで送っても同じ
  const lateAtt = await attend(env, a, 1);
  assert.equal(lateAtt.status, 409);
  assert.equal(lateAtt.json.code, "session_changed");
  assert.deepEqual(q(env, "SELECT session FROM trial_attendance"), [{ session: 1 }]);
  assert.equal((await submit(env, a, { session: 1, phase: "draft", letter_to_future_self: "手紙" })).json.code, "session_changed");

  // 今のセッション宛てなら通る
  assert.equal((await attend(env, a, 2)).status, 200);
  assert.equal((await submit(env, a, { session: 2, phase: "draft" })).status, 201);
  assert.deepEqual(q(env, "SELECT session, phase FROM trial_submissions"), [{ session: 2, phase: "draft" }]);
  await settle();
  // 拒否は理由コードつきで記録される（振り返りで件数を見られる）
  assert.equal(q(env, "SELECT COUNT(*) AS c FROM trial_events WHERE event='api_rejected' AND outcome='session_changed'")[0].c, 3);
});

test("#64 最終セッションの期限をまたいだ提出は、修了後として 409 になる", async () => {
  const env = makeEnv();
  const ss = await openClass(env);
  await finish(env, ss, 1);
  await finish(env, ss, 2);
  assert.equal((await attend(env, ss[0], 3)).status, 200);
  assert.equal((await submit(env, ss[0], { session: 3, phase: "draft" })).status, 201);
  expire(env);
  const r = await submit(env, ss[0], { session: 3, phase: "final", letter_reply: "返事" });
  assert.equal(r.status, 409);
  assert.equal(r.json.code, "session_changed");
  assert.equal(r.json.batch_status, "completed");
  assert.equal(q(env, "SELECT COUNT(*) AS c FROM trial_submissions WHERE session=3 AND phase='final'")[0].c, 0);
});

test("#64 session は必須。付いていない・範囲外・先のセッション宛ては記録しない", async () => {
  const env = makeEnv();
  const [a] = await openClass(env);
  for (const bad of [undefined, 0, 4, "1", 1.5]) {
    const r = await attend(env, a, bad);
    assert.equal(r.status, 400, `attendance session=${bad}`);
    assert.equal(r.json.code, "session_required");
    const s = await submit(env, a, { ...(bad === undefined ? {} : { session: bad }), phase: "draft", letter_to_future_self: "手紙" });
    assert.equal(s.status, 400, `submissions session=${bad}`);
    assert.equal(s.json.code, "session_required");
  }
  assert.equal((await attend(env, a, 2)).json.code, "session_changed", "まだ始まっていないセッション宛て");
  assert.deepEqual(q(env, "SELECT * FROM trial_attendance"), []);
  // 開校前のクラス宛て
  const w = await enroll(env, "かぜ");
  const r = await attend(env, w, 1);
  assert.equal(r.status, 409);
  assert.equal(r.json.code, "session_changed");
});

test("#64 確認のあと書き込みの直前にセッションが進んでも、前のセッションの作品は入らない", async () => {
  const env = makeEnv();
  const [a] = await openClass(env);
  assert.equal((await attend(env, a, 1)).status, 200);
  // 提出の書き込みの直前に、Cron がセッションを進めた状況を作る
  const real = env.DB;
  let fired = false;
  const wrap = (st, sql) => ({
    bind: (...args) => wrap(st.bind(...args), sql),
    first: () => st.first(), all: () => st.all(),
    run: async () => {
      if (!fired && /INSERT INTO trial_submissions/.test(sql)) {
        fired = true;
        real.raw.prepare("UPDATE trial_batches SET current_session=2 WHERE status='ready'").run();
      }
      return st.run();
    },
  });
  env.DB = { raw: real.raw, batch: (s) => real.batch(s), prepare: (sql) => wrap(real.prepare(sql), sql) };
  const r = await submit(env, a, { session: 1, phase: "draft", letter_to_future_self: "手紙" });
  assert.ok(fired);
  assert.equal(r.status, 409);
  assert.equal(r.json.code, "session_changed");
  assert.equal(r.json.current_session, 2);
  assert.deepEqual(q(env, "SELECT * FROM trial_submissions"), []);
});

test("#65 誰もアクセスしなくても、毎時の Cron で期限切れが進み、修了し、通知も届く", async (t) => {
  const env = makeEnv();
  const realFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, init) => { sent.push(JSON.parse(init.body)); return new Response(null, { status: 204 }); };
  t.after(() => { globalThis.fetch = realFetch; });

  const ss = await openClass(env);
  assert.equal((await call(env, "PUT", "/api/trial/webhook", { token: ss[0].token, body: { url: "https://hooks.example.com/a" } })).status, 200);
  // 3人が最終提出、1人は来ない
  await finish(env, ss.slice(0, 3), 1);
  assert.equal(batch(env).current_session, 1, "全員そろっていないので進まない");

  // 期限前の Cron では何も起きない
  await cron(env);
  assert.equal(batch(env).current_session, 1);
  assert.deepEqual(sent, []);

  // 期限が過ぎる。誰もアクセスしないまま Cron が進める
  expire(env);
  const before = Date.now();
  await cron(env);
  let b = batch(env);
  assert.equal(b.current_session, 2);
  assert.ok(new Date(b.session_started_at).getTime() >= before, "次のセッションは進めた時刻から始まる");
  assert.equal(new Date(b.session_deadline_at).getTime() - new Date(b.session_started_at).getTime(), 36 * 3600 * 1000);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].event, "session_advanced");
  assert.equal(sent[0].current_session, 2);
  assert.equal(sent[0].reason, "deadline");
  assert.equal(sent[0].session_deadline_at, b.session_deadline_at, "通知で次の期限が分かる");
  // 本来の期限は監査ログに残る
  assert.match(q(env, "SELECT detail FROM audit_log WHERE action='trial_deadline_advanced'")[0].detail, /:1->2 deadline=2000-01-01T00:00:00\.000Z$/);

  // 同じ時刻にもう一度 Cron が来ても、二重には進まない
  await cron(env);
  assert.equal(batch(env).current_session, 2);
  assert.equal(sent.length, 1);

  // セッション2・3も誰も来ないまま期限切れ → 修了する
  expire(env); await cron(env);
  assert.equal(batch(env).current_session, 3);
  expire(env); await cron(env);
  b = batch(env);
  assert.equal(b.status, "completed");
  assert.equal(b.current_session, 4);
  assert.deepEqual(sent.map((p) => p.event), ["session_advanced", "session_advanced", "trial_completed"]);
  const starts = q(env, "SELECT session, event, attr FROM trial_events WHERE event IN ('session_started','batch_completed') ORDER BY id");
  assert.deepEqual(starts.map((r) => [r.session, r.event, r.attr]), [
    [1, "session_started", "opened"], [2, "session_started", "deadline"], [3, "session_started", "deadline"], [4, "batch_completed", "deadline"],
  ]);
  // 修了後は連絡帳を受け取れる
  assert.equal((await call(env, "GET", "/api/trial/contact-book", { token: ss[0].token })).status, 200);
});

test("#65 Cron は、4名そろったまま未開校のクラスも開校する", async () => {
  const env = makeEnv();
  await openClass(env);
  env.DB.raw.prepare("UPDATE trial_batches SET status='waiting', current_session=0, session_started_at=NULL, session_deadline_at=NULL WHERE id <> 'lobby'").run();
  await cron(env);
  const b = batch(env);
  assert.equal(b.status, "ready");
  assert.equal(b.current_session, 1);
  assert.ok(b.session_deadline_at);
});

test("#65 Cron の種類を見分ける：毎時は体験入学だけ、登校バッチの Cron は体験入学を進めない", async () => {
  const env = { ...makeEnv(), SCHOOL_QUEUE: fakeQueue() };
  await openClass(env);
  expire(env);
  await cron(env, SCHOOL);
  assert.equal(batch(env).current_session, 1, "登校バッチの Cron では進まない");
  const queued = env.SCHOOL_QUEUE.sent.length;
  await cron(env, HOURLY);
  assert.equal(batch(env).current_session, 2);
  assert.equal(env.SCHOOL_QUEUE.sent.length, queued, "毎時の Cron は登校バッチを動かさない");
  // DB のない開発環境でも落ちない
  await worker.scheduled({ cron: HOURLY, scheduledTime: Date.now() }, {}, ctx);
  await settle();
});

test("#65 wrangler.toml の Cron と、コードが見分ける文字列が一致している", () => {
  const toml = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
  const src = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
  const crons = JSON.parse(toml.match(/^crons\s*=\s*(\[.*\])$/m)[1]);
  assert.deepEqual(crons, [SCHOOL, HOURLY]);
  assert.equal(src.match(/const TRIAL_SWEEP_CRON = "([^"]+)"/)[1], HOURLY);
});
