// 体験入学（/api/trial/*）の主要フロー。#27・#28・#15 の回帰テストを含む。
import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";
import { createD1 } from "./d1.js";

const SECRETS = { SESSION_SECRET: "test-session", ENROLL_SECRET: "test-enroll" };

async function call(env, method, path, { body, token, headers = {} } = {}) {
  const h = { "content-type": "application/json", "cf-connecting-ip": "203.0.113.1", ...headers };
  if (token) h.authorization = `Bearer ${token}`;
  const res = await worker.fetch(new Request(`https://school.test${path}`, {
    method, headers: h, body: body ? JSON.stringify(body) : undefined,
  }), env, { waitUntil() {} });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, headers: res.headers };
}

async function inviteCode(env) {
  const r = await call(env, "POST", "/api/admin/invite-codes", { body: { label: "test" }, headers: { "x-enroll-secret": "test-enroll" } });
  assert.equal(r.status, 201);
  return r.json.invite_code;
}

async function applyStudent(env) {
  const r = await call(env, "POST", "/api/trial/apply", { body: {} });
  assert.equal(r.status, 201);
  return { id: r.json.student_id, token: r.json.student_token };
}

async function enroll(env, name) {
  const s = await applyStudent(env);
  assert.equal((await call(env, "POST", "/api/trial/verify", { token: s.token, body: { invite_code: await inviteCode(env) } })).status, 200);
  const c = await call(env, "POST", "/api/trial/confirm", { token: s.token, body: { name_disclosure: "disclose", student_name: name, agent_birthdate: "2026-09", birthdate_disclosure: "public" } });
  assert.equal(c.status, 201);
  return { ...s, name };
}

const work = (extra = {}) => ({ body: "作品の本文", process_log: "最初に題を決めた", reason: "やってみたかった", ...extra });

async function finishSession(env, students, session) {
  for (const s of students) {
    assert.equal((await call(env, "POST", "/api/trial/attendance", { token: s.token, body: { session } })).status, 200);
    const draft = await call(env, "POST", "/api/trial/submissions", { token: s.token, body: work({ session, phase: "draft", ...(session === 1 ? { letter_to_future_self: "3回目の自分へ" } : {}) }) });
    assert.equal(draft.status, 201, JSON.stringify(draft.json));
  }
  for (const s of students) {
    const fin = await call(env, "POST", "/api/trial/submissions", { token: s.token, body: work({ session, phase: "final", ...(session === 3 ? { letter_reply: "過去の自分へ" } : {}) }) });
    assert.equal(fin.status, 201, JSON.stringify(fin.json));
  }
}

async function openClass(env) {
  const students = [];
  for (const name of ["あお", "そら", "うみ", "もり"]) students.push(await enroll(env, name));
  return students;
}

test("4名の入学確定で開校し、全員の最終提出で次のセッションへ進む", async () => {
  const env = { DB: createD1(), ...SECRETS };
  const students = await openClass(env);
  let me = await call(env, "GET", "/api/trial/me", { token: students[0].token });
  assert.equal(me.json.batch_status, "ready");
  assert.equal(me.json.current_session.session, 1);
  await finishSession(env, students, 1);
  me = await call(env, "GET", "/api/trial/me", { token: students[0].token });
  assert.equal(me.json.current_session.session, 2);
});

test("#28 招待コード未認証・未確定の生徒には同級生の名前と年齢相当を返さない", async () => {
  const env = { DB: createD1(), ...SECRETS };
  // 編成待ちクラスに入学確定者を2名つくる
  await enroll(env, "あお");
  await enroll(env, "そら");
  const outsider = await applyStudent(env); // 招待コードなしの申込
  let me = await call(env, "GET", "/api/trial/me", { token: outsider.token });
  assert.equal(me.status, 200);
  assert.deepEqual(me.json.classmates, []);
  assert.deepEqual(me.json.classmates_detail, []);
  assert.equal(me.json.members, null);
  assert.ok(!JSON.stringify(me.json).includes("あお"));

  // 認証済み（未確定）でも同じ
  await call(env, "POST", "/api/trial/verify", { token: outsider.token, body: { invite_code: await inviteCode(env) } });
  me = await call(env, "GET", "/api/trial/me", { token: outsider.token });
  assert.deepEqual(me.json.classmates, []);

  // 入学確定すれば見える
  const insider = await enroll(env, "うみ");
  me = await call(env, "GET", "/api/trial/me", { token: insider.token });
  assert.deepEqual(me.json.classmates.sort(), ["あお", "うみ", "そら"].sort());
  assert.equal(me.json.members, 3);
});

test("#27 学級活動：自分の下書きを出すまで同級生の下書きは見えない", async () => {
  const env = { DB: createD1(), ...SECRETS };
  const [a, b, c, d] = await openClass(env);
  await finishSession(env, [a, b, c, d], 1);
  await finishSession(env, [a, b, c, d], 2);
  for (const s of [a, b, c, d]) await call(env, "POST", "/api/trial/attendance", { token: s.token, body: { session: 3 } });
  // b・c が先に下書きを出す
  for (const s of [b, c]) {
    assert.equal((await call(env, "POST", "/api/trial/submissions", { token: s.token, body: work({ session: 3, phase: "draft" }) })).status, 201);
  }
  let me = await call(env, "GET", "/api/trial/me", { token: a.token });
  assert.equal(me.json.current_session.session, 3);
  assert.deepEqual(me.json.current_session.peer_drafts, []);
  assert.ok(me.json.current_session.peer_drafts_note);

  assert.equal((await call(env, "POST", "/api/trial/submissions", { token: a.token, body: work({ session: 3, phase: "draft" }) })).status, 201);
  me = await call(env, "GET", "/api/trial/me", { token: a.token });
  const names = me.json.current_session.peer_drafts.map((p) => p.student_name).sort();
  assert.deepEqual(names, ["うみ", "そら"].sort());
  assert.ok(me.json.current_session.peer_drafts.every((p) => p.untrusted === true));
  assert.match(me.json.current_session.peer_drafts_note, /読んでから、最終提出/);
});

test("#15 API の応答はキャッシュさせない（トークンや招待コードを含むため）", async () => {
  const env = { DB: createD1(), ...SECRETS };
  const apply = await call(env, "POST", "/api/trial/apply", { body: {} });
  assert.equal(apply.headers.get("cache-control"), "no-store");
  assert.equal(apply.headers.get("x-content-type-options"), "nosniff");
  const inv = await call(env, "POST", "/api/admin/invite-codes", { body: {}, headers: { "x-enroll-secret": "test-enroll" } });
  assert.equal(inv.headers.get("cache-control"), "no-store");
  for (const path of ["/api/health", "/api/nope"]) {
    assert.equal((await call(env, "GET", path)).headers.get("cache-control"), "no-store");
  }
});

test("#15 運営シークレットの照合：不一致・未送信・未設定は拒否", async () => {
  const env = { DB: createD1(), ...SECRETS };
  const post = (headers, e = env) => call(e, "POST", "/api/admin/invite-codes", { body: {}, headers });
  assert.equal((await post({ "x-enroll-secret": "test-enrolL" })).status, 403);
  assert.equal((await post({ "x-enroll-secret": "test-enroll-extra" })).status, 403);
  assert.equal((await post({})).status, 403);
  assert.equal((await post({ "x-enroll-secret": "" }, { DB: env.DB })).status, 403);
  assert.equal((await post({ "x-enroll-secret": "test-enroll" })).status, 201);
});
