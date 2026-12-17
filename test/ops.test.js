// 運営の停止手段と運用の備え（#30、#72）。
//  - 生徒・クラス・全体を止められる。止めている間も、書き出しと退学・全削除はできる
//  - 止めていた時間のぶん、期限が延びる。止めている間は Cron も進めない
//  - 生徒トークンを再発行すると、古いトークンは使えない
//  - 操作はすべて監査ログに残る。運営 API は運営シークレットなしでは使えない
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker from "../src/index.js";
import { statusAlerts, SUSPEND_REASONS } from "../src/ops.js";
import { NOTICES } from "../src/trial.js";
import { classifySql } from "../scripts/sqlguard.mjs";
import { normalizeBundle, tomlCrons } from "../scripts/live.mjs";
import { createD1 } from "./d1.js";

const makeEnv = (extra = {}) => ({ DB: createD1(), SESSION_SECRET: "test-session", ENROLL_SECRET: "test-enroll", CF_VERSION_METADATA: { id: "v-ops" }, GIT_COMMIT: "abcdef012345", ...extra });
const pending = [];
const ctx = { waitUntil(p) { pending.push(p); } };
async function settle() { while (pending.length) await pending.shift(); }
let ipSeq = 0;
async function call(env, method, path, { body, token, headers = {} } = {}) {
  const h = { "content-type": "application/json", "cf-connecting-ip": `198.51.100.${(ipSeq++ % 250) + 1}`, ...headers };
  if (token) h.authorization = `Bearer ${token}`;
  const res = await worker.fetch(new Request(`https://school.test${path}`, {
    method, headers: h, body: body ? JSON.stringify(body) : undefined,
  }), env, ctx);
  await settle();
  return { status: res.status, json: await res.json().catch(() => null) };
}
const op = (env, method, path, body) => call(env, method, `/api/admin/trial/${path}`, { body, headers: { "x-enroll-secret": "test-enroll" } });
const q = (env, sql, ...args) => env.DB.raw.prepare(sql).all(...args).map((r) => ({ ...r }));
let nameSeq = 0;
const NAMES = ["あお", "そら", "うみ", "もり", "かぜ", "ほし", "ゆき", "つき", "はな", "たに", "かわ", "いし"];
async function enroll(env) {
  const a = await call(env, "POST", "/api/trial/apply");
  const s = { id: a.json.student_id, token: a.json.student_token };
  const inv = await call(env, "POST", "/api/admin/invite-codes", { body: { label: `inv-${nameSeq}` }, headers: { "x-enroll-secret": "test-enroll" } });
  assert.equal((await call(env, "POST", "/api/trial/verify", { token: s.token, body: { invite_code: inv.json.invite_code } })).status, 200);
  const c = await call(env, "POST", "/api/trial/confirm", { token: s.token, body: { name_disclosure: "disclose", student_name: NAMES[nameSeq++ % NAMES.length] } });
  assert.equal(c.status, 201, JSON.stringify(c.json));
  s.batch = (await call(env, "GET", "/api/trial/me", { token: s.token })).json.batch_id;
  return s;
}
async function openClass(env) {
  const ss = [];
  for (let i = 0; i < 4; i++) ss.push(await enroll(env));
  const me = await call(env, "GET", "/api/trial/me", { token: ss[0].token });
  assert.equal(me.json.batch_status, "ready");
  return { ss, batch: me.json.batch_id };
}
const work = (extra) => ({ body: "作品の本文です", process_log: "過程", reason: "理由", ...extra });
const deadline = (env, batch) => q(env, "SELECT session_deadline_at AS d FROM trial_batches WHERE id=?", batch)[0].d;
const cron = async (env) => { await worker.scheduled({ cron: "17 * * * *", scheduledTime: Date.now() }, env, ctx); await settle(); };
const audit = (env) => q(env, "SELECT action FROM audit_log WHERE actor='operator' AND action LIKE 'trial_%' ORDER BY id").map((r) => r.action);

test("#30 運営 API は運営シークレットなしでは使えない", async () => {
  const env = makeEnv();
  for (const [method, path] of [["GET", "status"], ["POST", "pause"], ["POST", "resume"], ["POST", "students/x/suspend"], ["POST", "batches/x/suspend"], ["POST", "students/x/token"]]) {
    assert.equal((await call(env, method, `/api/admin/trial/${path}`, { body: method === "POST" ? { reason: "operator" } : undefined })).status, 403, path);
    assert.equal((await call(env, method, `/api/admin/trial/${path}`, { headers: { "x-enroll-secret": "wrong" } })).status, 403, path);
  }
  assert.deepEqual(q(env, "SELECT * FROM trial_settings"), []);
});

test("#30 生徒を止めると 403（理由は伏せる）。書き出しと退学はできる。再開すると元どおり", async () => {
  const env = makeEnv();
  const { ss, batch } = await openClass(env);
  const [a, b] = ss;
  assert.equal((await op(env, "POST", `students/${a.id}/suspend`, { reason: "bogus" })).json.code, "invalid_reason");
  assert.equal((await op(env, "POST", "students/no-such-student/suspend", { reason: "operator" })).status, 404);
  const r = await op(env, "POST", `students/${a.id}/suspend`, { reason: "safety_review" });
  assert.deepEqual([r.status, r.json.suspended, r.json.changed], [200, true, true]);
  assert.equal((await op(env, "POST", `students/${a.id}/suspend`, { reason: "operator" })).json.changed, false, "2回目は何も変えない");

  for (const [method, path, body] of [
    ["GET", "/api/trial/me"], ["GET", "/api/trial/enrollment"], ["GET", "/api/trial/contact-book"],
    ["POST", "/api/trial/attendance", { session: 1 }], ["POST", "/api/trial/submissions", work({ session: 1, phase: "draft", letter_to_future_self: "手紙" })],
    ["PUT", "/api/trial/webhook", { url: "https://example.com/hook" }], ["DELETE", "/api/trial/webhook"],
  ]) {
    const x = await call(env, method, path, { token: a.token, body });
    assert.deepEqual([x.status, x.json.code], [403, "suspended"], `${method} ${path}`);
    for (const reason of SUSPEND_REASONS) assert.ok(!x.json.error.includes(reason), "理由のコードを応答に出さない");
  }
  assert.deepEqual(q(env, "SELECT COUNT(*) AS c FROM trial_attendance")[0].c, 0, "止まっている間の出席は記録されない");
  // 同級生は止まらない
  assert.equal((await call(env, "POST", "/api/trial/attendance", { token: b.token, body: { session: 1 } })).status, 200);
  // 止まっていても、書き出しはできる
  assert.equal((await call(env, "GET", "/api/trial/export?format=json", { token: a.token })).status, 200);

  assert.equal((await op(env, "POST", `students/${a.id}/resume`)).json.changed, true);
  assert.equal((await call(env, "POST", "/api/trial/attendance", { token: a.token, body: { session: 1 } })).status, 200);
  assert.deepEqual(audit(env), ["trial_student_suspended", "trial_student_resumed"]);
  assert.deepEqual(q(env, "SELECT event, attr FROM trial_events WHERE event LIKE 'student_%' ORDER BY id"),
    [{ event: "student_suspended", attr: "safety_review" }, { event: "student_resumed", attr: null }]);

  // 止まったまま退学・全削除ができ、運営がその生徒に行った操作の監査ログも消える
  await op(env, "POST", `students/${a.id}/suspend`, { reason: "operator" });
  assert.equal((await call(env, "DELETE", "/api/trial/me", { token: a.token, body: { confirm: "DELETE" } })).status, 200);
  assert.equal(q(env, "SELECT COUNT(*) AS c FROM audit_log WHERE detail LIKE ?", `${a.id}%`)[0].c, 0);
  assert.equal(q(env, "SELECT COUNT(*) AS c FROM trial_events WHERE student_ref=?", a.id)[0].c, 0);
  assert.equal(deadline(env, batch) !== null, true);
});

test("#30 停止中の生徒の作品は、同級生に見せない。再開すると見える", async () => {
  const env = makeEnv();
  const { ss } = await openClass(env);
  for (const session of [1, 2]) {
    for (const s of ss) {
      await call(env, "POST", "/api/trial/attendance", { token: s.token, body: { session } });
      assert.equal((await call(env, "POST", "/api/trial/submissions", { token: s.token, body: work({ session, phase: "draft", letter_to_future_self: "手紙" }) })).status, 201);
    }
    for (const s of ss) assert.equal((await call(env, "POST", "/api/trial/submissions", { token: s.token, body: work({ session, phase: "final" }) })).status, 201);
  }
  for (const s of ss.slice(0, 2)) {
    await call(env, "POST", "/api/trial/attendance", { token: s.token, body: { session: 3 } });
    await call(env, "POST", "/api/trial/submissions", { token: s.token, body: work({ session: 3, phase: "draft" }) });
  }
  const view = async () => { const me = (await call(env, "GET", "/api/trial/me", { token: ss[0].token })).json; return [me.current_session.peer_drafts.length, me.peer_works.length]; };
  assert.deepEqual(await view(), [1, 6]);
  await op(env, "POST", `students/${ss[1].id}/suspend`, { reason: "safety_review" });
  assert.deepEqual(await view(), [0, 4], "停止中の生徒の下書きと清書は返さない");
  await op(env, "POST", `students/${ss[1].id}/resume`);
  assert.deepEqual(await view(), [1, 6]);
});

test("#30 クラスを止めると全員 403。Cron も進めない。再開すると、止めていた時間のぶん期限が延びる", async () => {
  const env = makeEnv();
  const { ss, batch } = await openClass(env);
  assert.equal((await op(env, "POST", "batches/lobby/suspend", { reason: "operator" })).status, 404, "待合は止める対象ではない");
  const before = deadline(env, batch);
  assert.equal((await op(env, "POST", `batches/${batch}/suspend`, { reason: "safety_review" })).json.changed, true);
  for (const s of ss) {
    const x = await call(env, "GET", "/api/trial/me", { token: s.token });
    assert.deepEqual([x.status, x.json.code], [403, "class_suspended"]);
  }
  assert.equal((await call(env, "GET", "/api/trial/export?format=json", { token: ss[0].token })).status, 200);
  // 止めたのを3時間前のことにし、期限も過ぎたことにする → Cron は進めない
  const threeHoursAgo = new Date(Date.now() - 3 * 3600 * 1000).toISOString();
  const expired = new Date(Date.now() - 3600 * 1000).toISOString();
  env.DB.raw.prepare("UPDATE trial_batches SET suspended_at=?, session_deadline_at=? WHERE id=?").run(threeHoursAgo, expired, batch);
  await cron(env);
  assert.equal(q(env, "SELECT current_session AS s FROM trial_batches WHERE id=?", batch)[0].s, 1, "止めている間は期限切れで進めない");
  // 再開：期限は「元の期限＋止めていた3時間」になり、まだ先
  const r = await op(env, "POST", `batches/${batch}/resume`);
  assert.equal(r.json.changed, true);
  const shifted = new Date(deadline(env, batch)).getTime() - new Date(expired).getTime();
  assert.ok(Math.abs(shifted - 3 * 3600 * 1000) < 5000, `延びた時間 ${shifted}ms`);
  assert.match(deadline(env, batch), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/, "期限は ISO 形式のまま");
  await cron(env);
  const me = await call(env, "GET", "/api/trial/me", { token: ss[0].token });
  assert.deepEqual([me.status, me.json.current_session.session], [200, 1]);
  assert.deepEqual(me.json.notices.map((n) => n.code), ["resumed"], "再開の告知が出る");
  assert.equal((await op(env, "POST", `batches/${batch}/resume`)).json.changed, false);
  assert.deepEqual(audit(env), ["trial_class_suspended", "trial_class_resumed"]);
  assert.ok(before);
});

test("#30 全体停止：申込も授業も 503。退学はできる。Cron は進めず、再開で全クラスの期限が延びる", async () => {
  const env = makeEnv();
  const { ss, batch } = await openClass(env);
  assert.equal((await op(env, "POST", "pause", { reason: "nope" })).json.code, "invalid_reason");
  assert.equal((await op(env, "POST", "pause", { reason: "incident" })).json.changed, true);
  assert.equal((await op(env, "POST", "pause", { reason: "maintenance" })).json.changed, false);
  assert.equal((await call(env, "GET", "/api/health")).json.paused, true);
  const apply = await call(env, "POST", "/api/trial/apply");
  assert.deepEqual([apply.status, apply.json.code], [503, "service_paused"]);
  const me = await call(env, "GET", "/api/trial/me", { token: ss[0].token });
  assert.deepEqual([me.status, me.json.code], [503, "service_paused"]);
  assert.equal((await call(env, "POST", "/api/trial/attendance", { token: ss[0].token, body: { session: 1 } })).status, 503);
  // 2時間前に止め、期限も過ぎたことにする
  const twoHoursAgo = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
  const expired = new Date(Date.now() - 1800 * 1000).toISOString();
  env.DB.raw.prepare("UPDATE trial_settings SET updated_at=? WHERE key='paused'").run(twoHoursAgo);
  env.DB.raw.prepare("UPDATE trial_batches SET session_deadline_at=? WHERE id=?").run(expired, batch);
  await cron(env);
  assert.equal(q(env, "SELECT current_session AS s FROM trial_batches WHERE id=?", batch)[0].s, 1);
  // 止まっていても退学・全削除はできる
  assert.equal((await call(env, "DELETE", "/api/trial/me", { token: ss[3].token, body: { confirm: "DELETE" } })).status, 200);
  const r = await op(env, "POST", "resume");
  assert.equal(r.json.changed, true);
  const shifted = new Date(deadline(env, batch)).getTime() - new Date(expired).getTime();
  assert.ok(Math.abs(shifted - 2 * 3600 * 1000) < 5000, `延びた時間 ${shifted}ms`);
  assert.equal((await call(env, "GET", "/api/health")).json.paused, false);
  assert.equal((await call(env, "GET", "/api/trial/me", { token: ss[0].token })).json.current_session.session, 1);
  assert.equal((await call(env, "POST", "/api/trial/apply")).status, 201);
  assert.equal((await op(env, "POST", "resume")).json.changed, false);
  assert.deepEqual(audit(env), ["trial_service_paused", "trial_service_resumed"]);
});

test("#30 生徒トークンを再発行すると古いトークンは使えず、新しいトークンで続きができる", async () => {
  const env = makeEnv();
  const { ss } = await openClass(env);
  const a = ss[0];
  await call(env, "POST", "/api/trial/attendance", { token: a.token, body: { session: 1 } });
  const r = await op(env, "POST", `students/${a.id}/token`);
  assert.equal(r.status, 201);
  assert.match(r.json.student_token, /^mg_trial_/);
  assert.notEqual(r.json.student_token, a.token);
  assert.equal((await call(env, "GET", "/api/trial/me", { token: a.token })).status, 401);
  const me = await call(env, "GET", "/api/trial/me", { token: r.json.student_token });
  assert.deepEqual([me.status, me.json.attended_sessions], [200, [1]]);
  assert.equal(q(env, "SELECT COUNT(*) AS c FROM audit_log WHERE detail LIKE '%mg_trial_%'")[0].c, 0, "トークンを監査ログに書かない");
  assert.deepEqual(audit(env), ["trial_token_reissued"]);
});

test("#72 期限の延長と告知：決まった種類だけ。/me の告知欄に出る", async () => {
  const env = makeEnv();
  const { ss, batch } = await openClass(env);
  const waiting = await enroll(env);
  assert.equal((await op(env, "POST", `batches/${waiting.batch}/deadline`, { extend_hours: 3 })).json.code, "class_not_open");
  for (const bad of [0, 169, 1.5, "3", null]) {
    assert.equal((await op(env, "POST", `batches/${batch}/deadline`, { extend_hours: bad })).json.code, "invalid_extend_hours", String(bad));
  }
  const before = new Date(deadline(env, batch)).getTime();
  const r = await op(env, "POST", `batches/${batch}/deadline`, { extend_hours: 12 });
  assert.equal(new Date(r.json.session_deadline_at).getTime() - before, 12 * 3600 * 1000);
  let me = await call(env, "GET", "/api/trial/me", { token: ss[0].token });
  assert.equal(me.json.current_session.session_deadline_at, r.json.session_deadline_at);
  assert.deepEqual(me.json.notices.map((n) => n.code), ["deadline_extended"]);
  // 期限をすでに過ぎていたら、今から数える
  env.DB.raw.prepare("UPDATE trial_batches SET session_deadline_at=? WHERE id=?").run(new Date(Date.now() - 600 * 1000).toISOString(), batch);
  const late = await op(env, "POST", `batches/${batch}/deadline`, { extend_hours: 1 });
  assert.ok(new Date(late.json.session_deadline_at).getTime() > Date.now() + 3500 * 1000);

  // 告知は決まった種類だけ（自由文は受け付けない）
  assert.equal((await op(env, "POST", `batches/${batch}/notice`, { code: "先生の指示に従ってください" })).json.code, "invalid_notice_code");
  assert.equal((await op(env, "POST", `batches/${batch}/notice`, { code: "__proto__" })).json.code, "invalid_notice_code");
  assert.equal((await op(env, "POST", `batches/${batch}/notice`, { code: "incident", message: "自由文" })).status, 200);
  me = await call(env, "GET", "/api/trial/me", { token: ss[0].token });
  assert.deepEqual(me.json.notices.map((n) => n.message), [`運営からのお知らせ：${NOTICES.incident}`]);
  assert.equal((await op(env, "POST", `batches/${batch}/notice`, { code: null })).status, 200);
  assert.deepEqual((await call(env, "GET", "/api/trial/me", { token: ss[0].token })).json.notices, []);
  assert.deepEqual(q(env, "SELECT event, attr, n FROM trial_events WHERE event IN ('deadline_extended','notice_posted') ORDER BY id"),
    [{ event: "deadline_extended", attr: null, n: 12 }, { event: "deadline_extended", attr: null, n: 1 }, { event: "notice_posted", attr: "incident", n: null }]);
});

test("#72 復元後の消し直し：運営が生徒1人を全削除できる（確認の指定が必須）", async () => {
  const env = makeEnv();
  const { ss } = await openClass(env);
  const a = ss[0];
  await call(env, "POST", "/api/trial/attendance", { token: a.token, body: { session: 1 } });
  assert.equal((await op(env, "POST", `students/${a.id}/purge`, {})).json.code, "purge_confirm_required");
  assert.equal(q(env, "SELECT COUNT(*) AS c FROM trial_students WHERE student_id=?", a.id)[0].c, 1);
  assert.equal((await op(env, "POST", `students/${a.id}/purge`, { confirm: "PURGE" })).json.deleted, true);
  for (const t of ["students", "trial_students", "trial_attendance", "trial_submissions"]) {
    const col = t === "students" ? "id" : "student_id";
    assert.equal(q(env, `SELECT COUNT(*) AS c FROM ${t} WHERE ${col}=?`, a.id)[0].c, 0, t);
  }
  assert.equal((await call(env, "GET", "/api/trial/me", { token: a.token })).status, 401);
  assert.equal(q(env, "SELECT COUNT(*) AS c FROM audit_log WHERE detail LIKE ? OR actor=?", `%${a.id}%`, a.id)[0].c, 0, "消した生徒のIDを監査ログに残さない");
  assert.equal(q(env, "SELECT COUNT(*) AS c FROM trial_events WHERE event='student_deleted'")[0].c, 1);
});

test("#72 1日1回の確認：止まったクラス・停止中・失敗を挙げる。名前やトークンは返さない", async () => {
  const env = makeEnv();
  const { ss, batch } = await openClass(env);
  let s = (await op(env, "GET", "status")).json;
  assert.deepEqual(s.alerts, []);
  assert.equal(s.version, "abcdef012345/v-ops");
  assert.deepEqual(s.classes.map((c) => [c.batch_id, c.cohort_no, c.status, c.enrolled, c.finals]), [[batch, 1, "ready", 4, 0]]);
  assert.equal(s.students.length, 4);
  assert.equal(s.rows[0].trial_students, 4);
  const text = JSON.stringify(s);
  for (const x of ss) assert.ok(!text.includes(x.token));
  for (const n of NAMES.slice(0, nameSeq)) assert.ok(!text.includes(`"${n}"`), `名前 ${n} を返さない`);
  assert.ok(!/code_hash|token_hash/.test(text));

  // 期限を3時間過ぎても進んでいないクラス（Cron が止まっている想定）＋ 生徒の停止 ＋ 内部エラーの記録
  env.DB.raw.prepare("UPDATE trial_batches SET session_deadline_at=? WHERE id=?").run(new Date(Date.now() - 3 * 3600 * 1000).toISOString(), batch);
  await op(env, "POST", `students/${ss[1].id}/suspend`, { reason: "impersonation" });
  env.DB.raw.prepare("INSERT INTO trial_events (occurred_at, batch_id, student_ref, event, outcome, attr) VALUES (?, ?, ?, 'api_rejected', 'internal_error', 'GET /api/trial/me')").run(new Date().toISOString(), batch, ss[2].id);
  env.DB.raw.prepare("INSERT INTO trial_events (occurred_at, batch_id, student_ref, event, outcome, attr) VALUES (?, ?, ?, 'webhook_sent', 'timeout', 'batch_ready')").run(new Date().toISOString(), batch, ss[2].id);
  s = (await op(env, "GET", "status")).json;
  assert.equal(s.alerts.length, 4, JSON.stringify(s.alerts));
  assert.ok(s.alerts.some((a) => a.includes("止まっています")));
  assert.ok(s.alerts.some((a) => a.includes(ss[1].id) && a.includes("impersonation")));
  assert.ok(s.alerts.some((a) => a.includes("内部エラー")));
  assert.ok(s.alerts.some((a) => a.includes("Webhook")));
  await op(env, "POST", "pause", { reason: "incident" });
  assert.ok((await op(env, "GET", "status")).json.alerts.some((a) => a.includes("全体停止中")));
  assert.deepEqual(statusAlerts({}), []);
});

test("#72 ヘルスチェックは版と D1 の状態を返し、マイグレーションが足りないと 503", async () => {
  const env = makeEnv();
  const ok = await call(env, "GET", "/api/health");
  assert.deepEqual([ok.status, ok.json], [200, { ok: true, service: "muse-gakuen", version: "abcdef012345/v-ops", db: "ok", paused: false }]);
  // コードだけ先に出て、テーブルが古い状態
  env.DB.raw.exec("ALTER TABLE trial_batches DROP COLUMN notice_code");
  const ng = await call(env, "GET", "/api/health");
  assert.deepEqual([ng.status, ng.json.ok, ng.json.db], [503, false, "error"]);
  assert.ok(!JSON.stringify(ng.json).includes("notice_code"), "例外の中身は応答に出さない");
  const none = await call(makeEnv({ DB: undefined }), "GET", "/api/health");
  assert.deepEqual([none.status, none.json.db], [200, "none"]);
});

test("#72 d1.mjs の見分け：読むだけ・書き換え・テーブル変更・複数の文", () => {
  const cases = {
    read: ["SELECT 1", " select * from trial_students ; ", "EXPLAIN QUERY PLAN SELECT 1", "WITH a AS (SELECT 1) SELECT * FROM a", "SELECT 'a;b' AS x", "SELECT 1 -- DELETE FROM x"],
    write: ["DELETE FROM trial_students", "UPDATE trial_batches SET status='closed'", "INSERT INTO x VALUES (1)", "REPLACE INTO x VALUES (1)", "WITH a AS (SELECT 1) DELETE FROM x", "/* SELECT */ DELETE FROM x"],
    schema: ["DROP TABLE trial_students", "alter table x add column y", "CREATE TABLE x (a)", "PRAGMA writable_schema=1", "-- note\nDROP TABLE x"],
    multi: ["SELECT 1; DELETE FROM x", "SELECT 1;SELECT 2"],
    empty: ["", "  ", "-- only a comment"],
  };
  for (const [kind, list] of Object.entries(cases)) for (const sql of list) assert.equal(classifySql(sql), kind, sql);
  const d1 = readFileSync(new URL("../scripts/d1.mjs", import.meta.url), "utf8");
  assert.ok(d1.includes("classifySql(sql)") && d1.includes("--confirm"), "d1.mjs が見分けと確認を使っている");
});

test("#72 Workers のログを保存する設定になっている", () => {
  const toml = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
  assert.match(toml, /\[observability\]\s*\nenabled = true/);
});

test("#26 デプロイの経路は1つ（npm run deploy ＝ 確かめてから wrangler）。wrangler の版は固定する", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.scripts.deploy, "node scripts/release.mjs");
  assert.match(pkg.devDependencies.wrangler, /^\d+\.\d+\.\d+$/, "版が動くと、同じコードでもまとめた結果が変わり、本番との比較がずれる");
  const release = readFileSync(new URL("../scripts/release.mjs", import.meta.url), "utf8");
  // 止まる条件が、デプロイより前にある
  const at = (text) => { const i = release.indexOf(text); assert.ok(i >= 0, text); return i; };
  const deployAt = at('wrangler(["deploy"');
  for (const gate of ['git(["status", "--porcelain"])', '"origin/main"', '["test"]', "checkLive()", "pendingMigrations()", "openClasses()", "if (checkOnly)"]) {
    assert.ok(at(gate) < deployAt, `${gate} はデプロイより前`);
  }
  assert.ok(release.includes("GIT_COMMIT:${commit}"));
});

test("#26 本番との比較：改行と書き出し名の違いだけなら同じ、コードが違えば違う", () => {
  const a = 'var x = 1;\nif (!ok)\n  return 1;\nvar src_default = { fetch };\nexport { src_default as default };\n';
  const b = 'var x = 1;\nif (!ok) return 1;\nvar index_default = { fetch };\nexport { index_default as default };\n';
  assert.notEqual(a, b);
  assert.equal(normalizeBundle(a), normalizeBundle(b));
  assert.notEqual(normalizeBundle(a), normalizeBundle(b.replace("return 1", "return 2")));
  assert.notEqual(normalizeBundle(a), normalizeBundle(b + "fetch('https://example.com');"));
  assert.deepEqual(tomlCrons(), ["0 23 * * SUN,TUE,THU", "17 * * * *"]);
  assert.deepEqual(tomlCrons("name = 'x'\n"), []);
});
