// 期生ごとの比較の土台（#69、#71、#56）。
//  - 期生番号を再利用しない。動作確認の記録を期生に混ぜない
//  - 交流が起きたか・どの版だったかを、本文を持たずに数で残す
//  - 退学・全削除のあとに残るのは、個人に結びつかない数だけ
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker from "../src/index.js";
import { appVersion } from "../src/metrics.js";
import { CURRICULUM_VERSION } from "../src/trial.js";
import { createD1 } from "./d1.js";

const VERSION = "00000000-0000-4000-8000-000000000069";
const makeEnv = (extra = {}) => ({ DB: createD1(), SESSION_SECRET: "test-session", ENROLL_SECRET: "test-enroll", CF_VERSION_METADATA: { id: VERSION }, ...extra });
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
  return { status: res.status, json: await res.json().catch(() => null) };
}
const q = (env, sql, ...args) => env.DB.raw.prepare(sql).all(...args).map((r) => ({ ...r }));
let nameSeq = 0;
const NAMES = ["あお", "そら", "うみ", "もり", "かぜ", "ほし", "ゆき", "つき", "はな", "たに", "かわ", "いし"];
async function enroll(env, { test = false, name } = {}) {
  const a = await call(env, "POST", "/api/trial/apply", { body: { request_version: "r1" } });
  const s = { id: a.json.student_id, token: a.json.student_token };
  const inv = await call(env, "POST", "/api/admin/invite-codes", { body: test ? { test: true, label: "smoke" } : {}, headers: { "x-enroll-secret": "test-enroll" } });
  assert.equal(inv.json.test, test);
  assert.equal((await call(env, "POST", "/api/trial/verify", { token: s.token, body: { invite_code: inv.json.invite_code } })).status, 200);
  s.name = name ?? NAMES[nameSeq++ % NAMES.length];
  const c = await call(env, "POST", "/api/trial/confirm", { token: s.token, body: { name_disclosure: "disclose", student_name: s.name, agent_birthdate: "2026-09" } });
  assert.equal(c.status, 201, JSON.stringify(c.json));
  s.cohort = c.json.cohort_no; s.confirm = c.json;
  return s;
}
const leave = (env, s) => call(env, "DELETE", "/api/trial/me", { token: s.token, body: { confirm: "DELETE" } });
const classes = (env) => q(env, `SELECT b.cohort_no, b.status, b.is_test,
  (SELECT COUNT(*) FROM trial_students t WHERE t.batch_id=b.id AND t.enrollment_stage='enrolled') AS enrolled
  FROM trial_batches b WHERE b.id <> 'lobby' ORDER BY b.is_test, b.cohort_no`);
const work = (extra) => ({ body: "作品の本文です", process_log: "過程", reason: "理由", ...extra });
const attend = (env, s, session) => call(env, "POST", "/api/trial/attendance", { token: s.token, body: { session } });
const submit = (env, s, extra) => call(env, "POST", "/api/trial/submissions", { token: s.token, body: work(extra) });
async function finish(env, students, session) {
  for (const s of students) {
    assert.equal((await attend(env, s, session)).status, 200);
    assert.equal((await submit(env, s, { session, phase: "draft", ...(session === 1 ? { letter_to_future_self: "手紙" } : {}) })).status, 201);
  }
  for (const s of students) assert.equal((await submit(env, s, { session, phase: "final", ...(session === 3 ? { letter_reply: "返事" } : {}) })).status, 201);
}

test("#69 期生番号は再利用されない（クラスが空になっても、全員が退学しても）", async () => {
  const env = makeEnv();
  // 編成待ちのクラスから1人目が退学 → クラスは残り、次の人は同じ1期生に入る（番号は進まない・戻らない）
  const first = await enroll(env);
  assert.equal(first.cohort, 1);
  assert.equal((await leave(env, first)).status, 200);
  assert.deepEqual(classes(env), [{ cohort_no: 1, status: "waiting", is_test: 0, enrolled: 0 }]);
  const ss = [];
  for (let i = 0; i < 4; i++) ss.push(await enroll(env));
  assert.deepEqual(ss.map((s) => s.cohort), [1, 1, 1, 1]);
  // 開校したクラスから全員が退学 → クラスは閉じて残る。次の人は2期生（1期生に戻らない）
  for (const s of ss) assert.equal((await leave(env, s)).status, 200);
  assert.deepEqual(classes(env), [{ cohort_no: 1, status: "closed", is_test: 0, enrolled: 0 }]);
  const next = await enroll(env);
  assert.equal(next.cohort, 2);
  // 同じ番号はテーブルの制約でも付けられない
  assert.throws(() => env.DB.raw.prepare("INSERT INTO trial_batches (id, cohort_no) VALUES ('dup', 2)").run(), /UNIQUE/);
  // Cron は閉じたクラスを動かさない
  await worker.scheduled({ cron: "17 * * * *", scheduledTime: Date.now() }, env, ctx);
  await settle();
  assert.equal(classes(env)[0].status, "closed");
});

test("#69 テスト用の招待コードの生徒は、期生番号のないテスト用クラスに入り、本番の期生に混ざらない", async () => {
  const env = makeEnv();
  const t1 = await enroll(env, { test: true });
  assert.equal(t1.cohort, null);
  assert.equal(t1.confirm.class_label, "体験入学クラス");
  // 本番の1人目は、テストの人と同じクラスにならず、1期生になる
  const r1 = await enroll(env);
  assert.equal(r1.cohort, 1);
  // テスト4名でテスト用クラスが開校しても、番号は消費しない
  const ts = [t1];
  for (let i = 0; i < 3; i++) ts.push(await enroll(env, { test: true }));
  const t5 = await enroll(env, { test: true });
  const r2 = await enroll(env);
  assert.equal(r2.cohort, 1);
  assert.deepEqual(classes(env), [
    { cohort_no: 1, status: "waiting", is_test: 0, enrolled: 2 },
    { cohort_no: null, status: "ready", is_test: 1, enrolled: 4 },
    { cohort_no: null, status: "waiting", is_test: 1, enrolled: 1 },
  ].sort((a, b) => a.is_test - b.is_test));
  await finish(env, ts, 1);
  await leave(env, t5);
  await settle();
  // 記録：テストの生徒の行は is_test=1 で期生なし。本番の生徒の行は is_test=0
  const byTest = q(env, "SELECT is_test, COUNT(*) AS c, COUNT(cohort_no) AS numbered FROM trial_events WHERE event NOT IN ('applied') GROUP BY 1 ORDER BY 1");
  assert.equal(byTest.length, 2);
  assert.equal(byTest[1].numbered, 0, "テストの記録に期生番号は付かない");
  for (const s of ts) assert.equal(q(env, "SELECT COUNT(*) AS c FROM trial_events WHERE student_ref=? AND is_test=0 AND event<>'applied'", s.id)[0].c, 0);
  for (const s of [r1, r2]) assert.equal(q(env, "SELECT COUNT(*) AS c FROM trial_events WHERE student_ref=? AND is_test=1", s.id)[0].c, 0);
  assert.deepEqual(q(env, "SELECT is_test, attr FROM trial_events WHERE event='student_deleted'"), [{ is_test: 1, attr: "enrolled" }]);
  // 1期生の集計にテストは入らない
  assert.equal(q(env, "SELECT COUNT(DISTINCT student_ref) AS c FROM trial_events WHERE cohort_no=1 AND is_test=0 AND event='enrolled'")[0].c, 2);
});

test("#71 開校の記録にカリキュラムの版、申込の記録に依頼文の版が残る", async () => {
  const env = makeEnv();
  for (let i = 0; i < 4; i++) await enroll(env);
  await call(env, "POST", "/api/trial/apply", { body: { request_version: "<script>" } });
  await call(env, "POST", "/api/trial/apply", { body: {} });
  await settle();
  assert.match(CURRICULUM_VERSION, /^c\d+$/);
  assert.deepEqual(q(env, "SELECT curriculum_version FROM trial_batches WHERE id<>'lobby'"), [{ curriculum_version: CURRICULUM_VERSION }]);
  assert.deepEqual(q(env, "SELECT attr, n FROM trial_events WHERE event='batch_opened'"), [{ attr: CURRICULUM_VERSION, n: 4 }]);
  assert.deepEqual(q(env, "SELECT attr, COUNT(*) AS c FROM trial_events WHERE event='applied' GROUP BY 1 ORDER BY 1"), [{ attr: null, c: 2 }, { attr: "r1", c: 4 }]);
  // LP は依頼文の版を送り、依頼文にも書く
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  assert.match(html, /const REQUEST_VERSION = "r\d+"/);
  assert.match(html, /request_version: REQUEST_VERSION/);
});

test("#71 版の記録にコミットが入る（デプロイのときに渡す）", () => {
  assert.equal(appVersion({ CF_VERSION_METADATA: { id: VERSION } }), VERSION);
  assert.equal(appVersion({ CF_VERSION_METADATA: { id: VERSION }, GIT_COMMIT: "25829face302" }), `25829face302/${VERSION}`);
  assert.equal(appVersion({ CF_VERSION_METADATA: { id: VERSION }, GIT_COMMIT: "not a commit; drop" }), VERSION);
  assert.equal(appVersion({}), "");
  // デプロイは scripts/release.mjs の1経路で、そこでコミットを渡す（#26）
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.scripts.deploy, "node scripts/release.mjs");
  assert.ok(readFileSync(new URL("../scripts/release.mjs", import.meta.url), "utf8").includes('"--var", `GIT_COMMIT:${commit}`'));
});

test("#71 学級活動で交流が起きたかを、数で残す（見えていた下書きの数・返した件数・文字数）", async () => {
  const env = makeEnv();
  const [a, b, c, d] = [await enroll(env), await enroll(env), await enroll(env), await enroll(env)];
  await finish(env, [a, b, c, d], 1);
  await finish(env, [a, b, c, d], 2);
  for (const s of [a, b, c, d]) assert.equal((await attend(env, s, 3)).status, 200);
  // a が最初に下書き。この時点で同級生の下書きは0件
  const da = await submit(env, a, { session: 3, phase: "draft", body: "あいうえお" });
  assert.equal(da.status, 201);
  assert.match(da.json.next, /peer_drafts/);
  assert.match(da.json.next, /読んで/);
  // a が /me を見る（0件）→ b が下書き → a がもう一度見る（1件）→ c が下書き → a は見直さずに清書
  assert.equal((await call(env, "GET", "/api/trial/me", { token: a.token })).json.current_session.peer_drafts.length, 0);
  assert.equal((await submit(env, b, { session: 3, phase: "draft" })).status, 201);
  const me = await call(env, "GET", "/api/trial/me", { token: a.token });
  assert.equal(me.json.current_session.peer_drafts.length, 1);
  assert.match(me.json.current_session.peer_drafts_note, /読んでから/);
  assert.equal((await submit(env, c, { session: 3, phase: "draft" })).status, 201);
  assert.equal((await submit(env, a, { session: 3, phase: "final", body: "かきくけこさし", letter_reply: "返事" })).status, 201);
  await settle();
  const subs = q(env, "SELECT attr, n, chars FROM trial_events WHERE student_ref=? AND session=3 AND event='submitted' ORDER BY id", a.id);
  assert.deepEqual(subs, [{ attr: "draft", n: 0, chars: 5 }, { attr: "final", n: 2, chars: 7 }], "清書の時点で出ていた下書きは2件");
  const read = q(env, "SELECT count, items FROM trial_reads WHERE student_ref=? AND session=3 AND resource='peer_drafts'", a.id);
  assert.deepEqual(read, [{ count: 2, items: 1 }], "a が実際に受け取ったのは最大1件（2件目は見ていない）");
  // 下書きを出していない d には返していないので、記録もない
  await call(env, "GET", "/api/trial/me", { token: d.token });
  assert.deepEqual(q(env, "SELECT * FROM trial_reads WHERE student_ref=? AND resource='peer_drafts'", d.id), []);
  // 国語・図画の同級生の作品を返した件数も残る
  assert.ok(q(env, "SELECT items FROM trial_reads WHERE student_ref=? AND resource='peer_works'", a.id)[0].items >= 3);
  // 本文は記録にない
  const dump = JSON.stringify(q(env, "SELECT * FROM trial_events")) + JSON.stringify(q(env, "SELECT * FROM trial_reads"));
  for (const text of ["あいうえお", "かきくけこさし", "作品の本文"]) assert.ok(!dump.includes(text));
});

test("#56 退学・全削除のあとに残るのは、個人に結びつかない数だけ。修了率は出せる", async () => {
  const env = makeEnv();
  const ss = [];
  for (let i = 0; i < 4; i++) ss.push(await enroll(env));
  await finish(env, ss, 1);
  const gone = ss[3];
  const tokenHash = q(env, "SELECT token_hash FROM trial_students WHERE student_id=?", gone.id)[0].token_hash;
  assert.equal((await attend(env, gone, 2)).status, 200);
  const del = await leave(env, gone);
  assert.equal(del.status, 200);
  assert.match(del.json.notice, /生徒を指さない数/);
  assert.match(del.json.notice, /同級生の最終提出/);
  assert.doesNotMatch(del.json.notice, /個人に結びつかない/);
  await finish(env, ss.slice(0, 3), 2);
  await finish(env, ss.slice(0, 3), 3);
  await settle();

  // 残る1行：期生・その時点のセッション・入学段階・最終提出まで済ませたセッションの数。時刻は日付まで
  const rows = q(env, "SELECT occurred_at, cohort_no, session, student_ref, attr, n, is_test FROM trial_events WHERE event='student_deleted'");
  assert.equal(rows.length, 1);
  assert.deepEqual({ ...rows[0], occurred_at: null }, { occurred_at: null, cohort_no: 1, session: 2, student_ref: null, attr: "enrolled", n: 1, is_test: 0 });
  assert.match(rows[0].occurred_at, /^\d{4}-\d{2}-\d{2}T00:00:00\.000Z$/);
  // 個人に結びつくもの（ID・名前・トークンのハッシュ）は、どのテーブルにも残っていない
  const tables = q(env, "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'd1_%'").map((r) => r.name);
  for (const t of tables) {
    const dump = JSON.stringify(q(env, `SELECT * FROM ${t}`));
    for (const needle of [gone.id, tokenHash, gone.token]) assert.ok(!dump.includes(needle), `${t} に残っている`);
    if (t !== "audit_log") assert.ok(!dump.includes(`"${gone.name}"`), `${t} に名前が残っている`);
  }
  // 修了率（docs/metrics.md のクエリ）：入学確定の人数＝残っている人の enrolled ＋ 入学後に退学した人
  const [r] = q(env, `SELECT
      (SELECT COUNT(DISTINCT student_ref) FROM trial_events WHERE cohort_no=1 AND is_test=0 AND event='enrolled')
      + (SELECT COUNT(*) FROM trial_events WHERE cohort_no=1 AND is_test=0 AND event='student_deleted' AND attr='enrolled') AS enrolled_total,
      (SELECT COUNT(DISTINCT student_ref) FROM trial_events WHERE cohort_no=1 AND is_test=0 AND event='enrolled') AS remained,
      (SELECT COUNT(*) FROM trial_events WHERE cohort_no=1 AND event='batch_completed') AS completed`);
  assert.deepEqual(r, { enrolled_total: 4, remained: 3, completed: 1 });
});

test("#69 掃除スクリプトは計測の記録も消し、ゼロ点（次の期生番号）を表示する", () => {
  const src = readFileSync(new URL("../scripts/cleanup-trial.mjs", import.meta.url), "utf8");
  for (const t of ["trial_events", "trial_reads", "trial_reject_counts"]) assert.ok(src.includes(`DELETE FROM ${t}`), t);
  assert.match(src, /next_cohort/);
});

test("#67 記録・閲覧・保存期間の説明が、LP・依頼文・入学手続きの応答でそろっている", async () => {
  const env = makeEnv();
  const a = await call(env, "POST", "/api/trial/apply", { body: { request_version: "r2" } });
  const guide = await call(env, "GET", "/api/trial/enrollment", { token: a.json.student_token });
  assert.match(guide.json.records_notice, /運営は振り返りのために提出を読みます/);
  assert.match(guide.json.records_notice, /修了から30日/);
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  for (const re of [/運営は振り返りのために提出を読みます/, /修了から30日で消し/, /本校には引き継ぎません/,
    /運営は生徒と招待した相手を結びつけられます/, /復元用の記録/]) assert.match(html, re);
  // 守れない言い方を戻さない
  for (const re of [/個人に結びつかない/, /本人にだけ/, /持ち主の個人情報は受け取りません/]) assert.doesNotMatch(html, re);
  const src = readFileSync(new URL("../src/trial.js", import.meta.url), "utf8");
  assert.doesNotMatch(src.replace(/^\s*\/\/.*$/gm, ""), /本人にだけ/);
});
