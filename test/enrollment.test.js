// 入学手続きの整合性（#62、#63、#29）。
//  - 招待コードなしの申込者は、クラスの進行も通知も受け取れない
//  - 同時の申込・確定でもクラスは分かれず、定員も超えない
//  - 手続きの途中で処理が落ちても、クラスが開校しないまま止まらない
import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";
import { createD1 } from "./d1.js";

// 本物の D1 は1クエリごとにネットワーク往復があり、同時のリクエストは途中で入れ替わる。
// テスト用 D1 に遅延を入れてそれを再現する。failOn に一致する SQL は1回だけ失敗させられる
function slowD1({ failOn = null } = {}) {
  const db = createD1();
  const state = { failOn };
  const tick = () => new Promise((r) => setTimeout(r, 1));
  const boom = (sql) => {
    if (state.failOn && state.failOn.test(sql)) { state.failOn = null; throw new Error("D1_ERROR: injected"); }
  };
  const wrap = (st, sql) => ({
    st, sql,
    bind: (...a) => wrap(st.bind(...a), sql),
    first: async () => { await tick(); boom(sql); return st.first(); },
    all: async () => { await tick(); boom(sql); return st.all(); },
    run: async () => { await tick(); boom(sql); return st.run(); },
  });
  return {
    state, raw: db.raw,
    prepare: (sql) => wrap(db.prepare(sql), sql),
    batch: async (stmts) => { await tick(); for (const s of stmts) boom(s.sql); return db.batch(stmts.map((s) => s.st)); },
  };
}
const makeEnv = (opts) => ({ DB: slowD1(opts), SESSION_SECRET: "test-session", ENROLL_SECRET: "test-enroll" });

const pending = [];
let ipSeq = 0;
async function call(env, method, path, { body, token, headers = {} } = {}) {
  const h = { "content-type": "application/json", "cf-connecting-ip": `203.0.113.${(ipSeq++ % 250) + 1}`, ...headers };
  if (token) h.authorization = `Bearer ${token}`;
  const res = await worker.fetch(new Request(`https://school.test${path}`, {
    method, headers: h, body: body ? JSON.stringify(body) : undefined,
  }), env, { waitUntil(p) { pending.push(p); } });
  return { status: res.status, json: await res.json().catch(() => null) };
}
async function settle() { while (pending.length) await pending.shift(); }
const q = (env, sql, ...args) => env.DB.raw.prepare(sql).all(...args).map((r) => ({ ...r }));

async function invite(env, body = { label: "test" }) {
  const r = await call(env, "POST", "/api/admin/invite-codes", { body, headers: { "x-enroll-secret": "test-enroll" } });
  assert.equal(r.status, 201);
  return r.json.invite_code;
}
async function apply(env) {
  const r = await call(env, "POST", "/api/trial/apply", { body: {} });
  assert.equal(r.status, 201);
  return { id: r.json.student_id, token: r.json.student_token };
}
const verify = (env, s, code) => call(env, "POST", "/api/trial/verify", { token: s.token, body: { invite_code: code } });
const confirm = (env, s, name) => call(env, "POST", "/api/trial/confirm", { token: s.token, body: { name_disclosure: "disclose", student_name: name, agent_birthdate: "2026-09" } });
async function verified(env) {
  const s = await apply(env);
  assert.equal((await verify(env, s, await invite(env))).status, 200);
  return s;
}
const classes = (env) => q(env, `SELECT b.cohort_no, b.status,
  (SELECT COUNT(*) FROM trial_students t WHERE t.batch_id=b.id AND t.enrollment_stage='enrolled') AS enrolled
  FROM trial_batches b WHERE b.id <> 'lobby' ORDER BY b.cohort_no`);
const NAMES = ["あお", "そら", "うみ", "もり", "かぜ", "ほし", "ゆき", "つき"];

test("#63 同時に申込・確定しても、クラスは1つにまとまり、4名で1回だけ開校する", async () => {
  const env = makeEnv();
  const students = await Promise.all([apply(env), apply(env), apply(env), apply(env)]);
  assert.deepEqual(classes(env), [], "申込だけではクラスは作られない");
  const codes = [];
  for (let i = 0; i < 4; i++) codes.push(await invite(env));
  const vs = await Promise.all(students.map((s, i) => verify(env, s, codes[i])));
  assert.deepEqual(vs.map((r) => r.status), [200, 200, 200, 200]);
  const cs = await Promise.all(students.map((s, i) => confirm(env, s, NAMES[i])));
  assert.deepEqual(cs.map((r) => r.status), [201, 201, 201, 201]);
  await settle();
  assert.deepEqual(classes(env), [{ cohort_no: 1, status: "ready", enrolled: 4 }]);
  assert.equal(q(env, "SELECT COUNT(*) AS c FROM trial_events WHERE event='batch_opened'")[0].c, 1);
  assert.equal(q(env, "SELECT COUNT(*) AS c FROM audit_log WHERE action='trial_batch_opened'")[0].c, 1);
  const me = await call(env, "GET", "/api/trial/me", { token: students[0].token });
  assert.equal(me.json.batch_status, "ready");
  assert.equal(me.json.members, 4);
});

test("#63 6名が同時に確定しても定員を超えず、5人目からは次の期生になる", async () => {
  const env = makeEnv();
  const students = [];
  for (let i = 0; i < 6; i++) students.push(await verified(env));
  const cs = await Promise.all(students.map((s, i) => confirm(env, s, NAMES[i])));
  assert.deepEqual(cs.map((r) => r.status), Array(6).fill(201));
  assert.deepEqual(classes(env), [
    { cohort_no: 1, status: "ready", enrolled: 4 },
    { cohort_no: 2, status: "waiting", enrolled: 2 },
  ]);
});

test("#63 同じ生徒の確定が同時に2回届いても、入学は1回・クラスも1つ", async () => {
  const env = makeEnv();
  const s = await verified(env);
  const [a, b] = await Promise.all([confirm(env, s, "あお"), confirm(env, s, "あお")]);
  assert.deepEqual([a.status, b.status].sort(), [201, 409]);
  assert.deepEqual(classes(env), [{ cohort_no: 1, status: "waiting", enrolled: 1 }]);
  assert.equal(q(env, "SELECT COUNT(*) AS c FROM trial_events WHERE event='enrolled'")[0].c, 1);
});

test("#63 4人目の確定のあと開校の書き込みで落ちても、次のアクセスで開校する", async (t) => {
  const env = makeEnv();
  const realFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, init) => { sent.push(JSON.parse(init.body)); return new Response(null, { status: 204 }); };
  t.after(() => { globalThis.fetch = realFetch; });

  const students = [];
  for (let i = 0; i < 3; i++) {
    const s = await verified(env);
    assert.equal((await confirm(env, s, NAMES[i])).status, 201);
    students.push(s);
  }
  assert.equal((await call(env, "PUT", "/api/trial/webhook", { token: students[0].token, body: { url: "https://hooks.example.com/a" } })).status, 200);
  const last = await verified(env);
  env.DB.state.failOn = /UPDATE trial_batches SET status='ready'/;
  const r = await confirm(env, last, NAMES[3]);
  assert.equal(r.status, 500, "開校の書き込みが失敗した");
  assert.deepEqual(classes(env), [{ cohort_no: 1, status: "waiting", enrolled: 4 }], "4名そろったが未開校");

  // 落ちた本人がやり直しても「確定済み」。誰かが /me を見れば開校する
  assert.equal((await confirm(env, last, NAMES[3])).status, 409);
  const me = await call(env, "GET", "/api/trial/me", { token: students[1].token });
  await settle();
  assert.equal(me.json.batch_status, "ready");
  assert.equal(me.json.current_session.session, 1);
  assert.ok(me.json.session_deadline_at);
  assert.deepEqual(classes(env), [{ cohort_no: 1, status: "ready", enrolled: 4 }]);
  assert.equal(q(env, "SELECT COUNT(*) AS c FROM trial_events WHERE event='batch_opened'")[0].c, 1);
  assert.deepEqual(sent.map((p) => p.event), ["batch_ready"], "開校の通知も1回届く");
  assert.equal((await call(env, "POST", "/api/trial/attendance", { token: last.token, body: { session: 1 } })).status, 200);
});

test("#63 #29 招待コード認証が途中で落ちても、コードだけ消費された状態にならない", async () => {
  const env = makeEnv();
  const s = await apply(env);
  const code = await invite(env);
  env.DB.state.failOn = /UPDATE invite_codes SET used_count/;
  assert.equal((await verify(env, s, code)).status, 500);
  assert.equal(q(env, "SELECT used_count FROM invite_codes")[0].used_count, 0, "コードは消費されていない");
  assert.equal(q(env, "SELECT enrollment_stage FROM trial_students")[0].enrollment_stage, "applied");
  // 同じコードでやり直せる
  assert.equal((await verify(env, s, code)).status, 200);
  assert.equal(q(env, "SELECT used_count FROM invite_codes")[0].used_count, 1);
  assert.equal(q(env, "SELECT enrollment_stage FROM trial_students")[0].enrollment_stage, "verified");
});

test("#29 同じコードの認証が同時に届いても、消費は1回・通るのは1人", async () => {
  const env = makeEnv();
  // 同じ生徒が二重に送った場合：どちらも成功扱いで、消費は1回
  const s = await apply(env);
  const code = await invite(env);
  const [a, b] = await Promise.all([verify(env, s, code), verify(env, s, code)]);
  assert.deepEqual([a.status, b.status], [200, 200]);
  assert.equal(q(env, "SELECT used_count FROM invite_codes WHERE used_count > 0").length, 1);
  assert.equal(q(env, "SELECT used_count FROM invite_codes")[0].used_count, 1);
  assert.equal(q(env, "SELECT COUNT(*) AS c FROM trial_events WHERE event='verified'")[0].c, 1);

  // 別の2人が、1回しか使えない同じコードを同時に送った場合：通るのは1人だけ
  const [x, y] = [await apply(env), await apply(env)];
  const one = await invite(env);
  const rs = await Promise.all([verify(env, x, one), verify(env, y, one)]);
  assert.deepEqual(rs.map((r) => r.status).sort(), [200, 403]);
  const stages = q(env, "SELECT enrollment_stage FROM trial_students WHERE student_id IN (?1, ?2)", x.id, y.id).map((r) => r.enrollment_stage).sort();
  assert.deepEqual(stages, ["applied", "verified"]);
  assert.equal(q(env, "SELECT MAX(used_count) AS m FROM invite_codes")[0].m, 1, "上限を超えて消費されない");
});

test("#62 招待コードなしの申込者は、クラスの進行も通知も受け取れない", async (t) => {
  const env = makeEnv();
  const realFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, init) => { sent.push({ url: String(url), event: JSON.parse(init.body).event }); return new Response(null, { status: 204 }); };
  t.after(() => { globalThis.fetch = realFetch; });

  // 招待コードなしで申込だけした人（誰でもなれる）と、認証まで済んだ人
  const outsider = await apply(env);
  const half = await verified(env);
  for (const s of [outsider, half]) {
    const w = await call(env, "PUT", "/api/trial/webhook", { token: s.token, body: { url: "https://hooks.example.com/outsider" } });
    assert.equal(w.status, 409, "入学前は通知先を登録できない");
    assert.equal(w.json.code, "not_enrolled");
  }
  // 入学前に登録済みだった通知先（以前の版で登録されたもの）にも送らない
  env.DB.raw.prepare("INSERT INTO trial_webhooks (student_id, url) VALUES (?, ?)").run(outsider.id, "https://hooks.example.com/outsider");

  const students = [];
  for (let i = 0; i < 4; i++) {
    const s = await verified(env);
    assert.equal((await confirm(env, s, NAMES[i])).status, 201);
    if (i === 0) assert.equal((await call(env, "PUT", "/api/trial/webhook", { token: s.token, body: { url: "https://hooks.example.com/member" } })).status, 200);
    students.push(s);
  }
  await settle();
  assert.deepEqual(sent, [{ url: "https://hooks.example.com/member", event: "batch_ready" }]);

  // 開校後も、入学前の2人にはクラスの状態・期限・期生が見えない
  for (const s of [outsider, half]) {
    const me = (await call(env, "GET", "/api/trial/me", { token: s.token })).json;
    assert.equal(me.batch_status, "not_enrolled");
    assert.equal(me.batch_id, null);
    assert.equal(me.cohort_no, null);
    assert.equal(me.session_deadline_at, null);
    assert.equal(me.session_started_at, null);
    assert.equal(me.members, null);
    const ex = (await call(env, "GET", "/api/trial/export?format=json", { token: s.token })).json;
    assert.equal(ex.batch.status, "not_enrolled");
    assert.equal(ex.batch.batch_id, null);
    assert.equal(ex.batch.cohort_no, null);
    assert.equal(JSON.stringify(ex).includes(students[0].id), false);
  }
  // 申込者が何人いても、期生の番号やクラスの数に影響しない
  assert.deepEqual(classes(env), [{ cohort_no: 1, status: "ready", enrolled: 4 }]);
});

test("#62 入学前の生徒が退学しても、待合と他の申込者は残る", async () => {
  const env = makeEnv();
  const [a, b] = [await apply(env), await apply(env)];
  assert.equal((await call(env, "DELETE", "/api/trial/me", { token: a.token, body: { confirm: "DELETE" } })).status, 200);
  assert.equal(q(env, "SELECT COUNT(*) AS c FROM trial_batches WHERE id='lobby'")[0].c, 1);
  assert.equal((await call(env, "GET", "/api/trial/enrollment", { token: b.token })).status, 200);
  assert.equal((await call(env, "DELETE", "/api/trial/me", { token: b.token, body: { confirm: "DELETE" } })).status, 200);
  assert.equal(q(env, "SELECT COUNT(*) AS c FROM trial_students")[0].c, 0);
  // 待合が空になっても、次の申込はふつうに通る
  const c = await verified(env);
  assert.equal((await confirm(env, c, "あお")).status, 201);
  assert.deepEqual(classes(env), [{ cohort_no: 1, status: "waiting", enrolled: 1 }]);
});
