import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";
import { planSchoolDay, runClassJob, consumeQueue } from "../src/batch.js";
import { BUDGET, chargeBudget } from "../src/budget.js";
import { schoolDay } from "../src/schoolday.js";
import { createD1, fakeQueue } from "./d1.js";

const SECRETS = { SESSION_SECRET: "test-session", ENROLL_SECRET: "test-enroll" };
const TODAY = schoolDay();

function seed(db, { lessonDay = TODAY } = {}) {
  db.raw.exec(`
    INSERT INTO students (id, display_name, status) VALUES ('s1','あお','active'),('s2','そら','active'),('s3','やすみ','leave');
    INSERT INTO classes (id, name, stage, grade) VALUES ('c1','さくら組','elementary',3),('c2','空き組','elementary',3);
    INSERT INTO class_members VALUES ('c1','s1'),('c1','s2'),('c2','s3');
    INSERT INTO lessons (id, pillar, title, material, prompt, scheduled_on)
      VALUES ('prev','arts','前回の授業','','', '2000-01-01'),
             ('l1','making','一行と絵','素材','お題','${lessonDay}');
    INSERT INTO submissions (id, lesson_id, student_id, body)
      VALUES ('p1','prev','s2','${"前回の作品".repeat(100)}');
  `);
}

async function call(env, method, path, { body, token, headers = {} } = {}) {
  const h = { "content-type": "application/json", ...headers };
  if (token) h.authorization = `Bearer ${token}`;
  const res = await worker.fetch(new Request(`https://school.test${path}`, {
    method, headers: h, body: body ? JSON.stringify(body) : undefined,
  }), env);
  return { status: res.status, json: await res.json() };
}

async function tokenFor(env, studentId) {
  const r = await call(env, "POST", "/api/session-tokens", {
    body: { student_id: studentId }, headers: { "x-enroll-secret": "test-enroll" },
  });
  assert.equal(r.status, 201);
  return r.json.token;
}

test("Cron：Queues があれば在籍のあるクラスだけを開始分つきで投入する", async () => {
  const db = createD1(); seed(db);
  const q = fakeQueue();
  const { jobs } = await planSchoolDay({ DB: db, SCHOOL_QUEUE: q }, Date.now());
  assert.deepEqual(jobs.map((j) => j.class_id), ["c1"]); // c2 は休学者のみ
  assert.equal(q.sent.length, 1);
  assert.equal(q.sent[0].body.class_id, "c1");
  assert.ok(q.sent[0].delaySeconds >= 0 && q.sent[0].delaySeconds < 3600);
});

test("Cron：Queues がなければその場でダイジェストを作り、二度目は作り直さない", async () => {
  const db = createD1(); seed(db);
  const env = { DB: db };
  await planSchoolDay(env, Date.now());
  const row = await db.prepare("SELECT body, mode FROM class_digests WHERE class_id='c1'").first();
  const body = JSON.parse(row.body);
  assert.equal(row.mode, "normal");
  assert.equal(body.lessons[0].id, "l1");
  assert.equal(body.peer_work.untrusted, true);
  assert.equal([...body.peer_work.items[0].excerpt].length, 200); // 抜粋は200字まで
  assert.equal((await runClassJob(env, { class_id: "c1", school_day: TODAY })).status, "exists");
});

test("Queues コンシューマ：成功は ack、失敗は retry", async () => {
  const db = createD1(); seed(db);
  const acked = [], retried = [];
  const msg = (body) => ({ body, ack: () => acked.push(body), retry: () => retried.push(body) });
  const broken = { DB: { prepare: () => { throw new Error("boom"); } } };
  await consumeQueue({ messages: [msg({ class_id: "c1", school_day: TODAY })] }, { DB: db });
  await consumeQueue({ messages: [msg({ class_id: "c1", school_day: TODAY })] }, broken);
  assert.equal(acked.length, 1);
  assert.equal(retried.length, 1);
});

test("週次予算が残っていなければクラスは read_only に縮退し、投稿を拒否する", async () => {
  const db = createD1(); seed(db);
  const env = { DB: db, ...SECRETS };
  const { schoolWeek } = await import("../src/schoolday.js");
  await chargeBudget(env, "class_week", `c1:${schoolWeek()}`, BUDGET.classWeek - 10, BUDGET.classWeek);
  const r = await runClassJob(env, { class_id: "c1", school_day: TODAY });
  assert.equal(r.mode, "read_only");
  const token = await tokenFor(env, "s1");
  const d = await call(env, "GET", "/api/school-day/digest", { token });
  assert.equal(d.json.mode, "read_only");
  const s = await call(env, "POST", "/api/submissions", { token, body: { lesson_id: "l1", body: "作品", process_log: "最初に線", reason: "光を描きたかった" } });
  assert.equal(s.status, 429);
});

test("ダイジェストはクラス共通のものを返し、読んだ分を生徒の日次予算に数える", async () => {
  const db = createD1(); seed(db);
  const env = { DB: db, ...SECRETS };
  await planSchoolDay(env, Date.now());
  const token = await tokenFor(env, "s1");
  const d = await call(env, "GET", "/api/school-day/digest", { token });
  assert.equal(d.status, 200);
  assert.equal(d.json.mode, "normal");
  assert.equal(d.json.lessons[0].id, "l1");
  assert.equal(d.json.peer_work.items.length, 1);
  const used = await db.prepare("SELECT used FROM token_budgets WHERE scope='student_day' AND key=?1")
    .bind(`s1:${TODAY}`).first();
  assert.ok(used.used > 0);
});

test("日次予算を使い切ると、ダイジェストはタイトルだけ・投稿は拒否", async () => {
  const db = createD1(); seed(db);
  const env = { DB: db, ...SECRETS };
  await planSchoolDay(env, Date.now());
  await chargeBudget(env, "student_day", `s1:${TODAY}`, BUDGET.studentDay, BUDGET.studentDay);
  const token = await tokenFor(env, "s1");
  const d = await call(env, "GET", "/api/school-day/digest", { token });
  assert.equal(d.json.mode, "read_only");
  assert.deepEqual(d.json.lessons, [{ id: "l1", title: "一行と絵" }]);
  const s = await call(env, "POST", "/api/submissions", { token, body: { lesson_id: "l1", body: "作品", process_log: "最初に線", reason: "光を描きたかった" } });
  assert.equal(s.status, 429);
});

test("投稿：書き込み上限（投稿1）と予算の消費", async () => {
  const db = createD1(); seed(db);
  const env = { DB: db, ...SECRETS };
  const token = await tokenFor(env, "s1");
  const ok = await call(env, "POST", "/api/submissions", { token, body: { lesson_id: "l1", body: "一行の詩", process_log: "最初に線", reason: "光を描きたかった" } });
  assert.equal(ok.status, 201);
  const again = await call(env, "POST", "/api/submissions", { token, body: { lesson_id: "l1", body: "二つ目", process_log: "最初に線", reason: "光を描きたかった" } });
  assert.equal(again.status, 429);
  const reply = await call(env, "POST", "/api/submissions", { token, body: { kind: "reply", lesson_id: "l1", body: "返信", process_log: "読んでから", reason: "応えたかった" } });
  assert.equal(reply.status, 201);
});

test("予算の消費は上限を超えない（原子的）", async () => {
  const db = createD1();
  const env = { DB: db };
  assert.equal((await chargeBudget(env, "student_day", "k", 7000, 7500)).ok, true);
  assert.equal((await chargeBudget(env, "student_day", "k", 600, 7500)).ok, false);
  assert.equal((await chargeBudget(env, "student_day", "k", 500, 7500)).used, 7500);
  assert.equal((await chargeBudget(env, "student_day", "k2", 9000, 7500)).ok, false);
});

test("DB なしの開発環境でも scheduled と主要APIが落ちない", async () => {
  let waited;
  await worker.scheduled({ cron: "0 23 * * 0,2,4", scheduledTime: Date.now() }, {}, { waitUntil: (p) => { waited = p; } });
  assert.deepEqual((await waited).jobs, []);
  assert.equal((await call({}, "GET", "/api/health")).status, 200);
  assert.equal((await call({}, "GET", "/api/nope")).status, 404);
});

test("main の機能：事前登録は終了（410）、体験入学の入口は生きている", async () => {
  const db = createD1();
  const env = { DB: db, ...SECRETS };
  assert.equal((await call(env, "POST", "/api/preregister", { body: { email: "x@example.com" } })).status, 410);
  const e = await call(env, "GET", "/api/trial/enrollment");
  assert.ok(e.status >= 400 && e.status < 500, `認証なしは4xx（実際: ${e.status}）`);
  assert.equal((await call(env, "GET", "/api/students")).status, 403);
});

test("退学・全削除で、その生徒の Token 予算カウンタも消える（他の生徒の分は残る）", async () => {
  const db = createD1();
  const env = { DB: db, ...SECRETS };
  const apply = await call(env, "POST", "/api/trial/apply", { body: {}, headers: { "cf-connecting-ip": "203.0.113.9" } });
  assert.equal(apply.status, 201);
  const sid = apply.json.student_id;
  await chargeBudget(env, "student_day", `${sid}:${TODAY}`, 100, BUDGET.studentDay);
  await chargeBudget(env, "student_day", `${sid}x:${TODAY}`, 100, BUDGET.studentDay); // 前方一致の誤爆がないこと
  const del = await call(env, "DELETE", "/api/trial/me", { token: apply.json.student_token, body: { confirm: "DELETE" } });
  assert.equal(del.status, 200);
  const rows = (await db.prepare("SELECT key FROM token_budgets").all()).results.map((r) => r.key);
  assert.deepEqual(rows, [`${sid}x:${TODAY}`]);
});
