#!/usr/bin/env node
// スモークテスト（#72）：テスト用の招待コードで入った1体を、申込から退学・全削除まで通す。
// テスト用の招待コードの生徒は、期生番号のないテスト用クラスにだけ入るので、本番の期生の記録に混ざらない。
// 使い方:
//   1) テスト用の招待コードを1つ発行する（本番）
//        node scripts/admin.mjs issue-invites --count 1 --test --label-prefix smoke
//   2) そのファイルを渡して実行する
//        node scripts/smoke.mjs --base https://muse-gakuen.6tn.workers.dev --invite-file <発行されたファイル> [--commit <デプロイしたコミット>]
//   ローカル（wrangler dev）では、運営シークレットを環境変数で渡すと招待コードも自分で発行する:
//        MUSE_ENROLL_SECRET=local-test-enroll node scripts/smoke.mjs --base http://127.0.0.1:8787
// 招待コードや生徒トークンは表示しない。最後に必ず退学・全削除を試みる。
import { readFileSync } from "node:fs";

const args = process.argv.slice(2);
const opt = (name, fallback = null) => { const i = args.indexOf("--" + name); return i >= 0 ? args[i + 1] : fallback; };
const base = (opt("base") ?? "").replace(/\/$/, "");
if (!/^https?:\/\//.test(base)) {
  console.error("使い方: node scripts/smoke.mjs --base <URL> --invite-file <ファイル> [--commit <コミット>]");
  process.exit(2);
}
let failed = 0;
const check = (ok, name, extra = "") => { if (!ok) failed++; console.log(`${ok ? "OK  " : "FAIL"} ${name}${extra ? " — " + extra : ""}`); return ok; };
async function call(method, path, { token, body, headers = {} } = {}) {
  const h = { "content-type": "application/json", "user-agent": "muse-gakuen-smoke/1.0", ...headers };
  if (token) h.authorization = `Bearer ${token}`;
  const res = await fetch(base + path, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text };
}

// 1) 版と D1
const health = await call("GET", "/api/health");
check(health.status === 200 && health.json?.db === "ok", "ヘルスチェック（D1 に届き、最新のマイグレーションまで入っている）", `status=${health.status} db=${health.json?.db} version=${health.json?.version}`);
const commit = opt("commit");
if (commit) check(String(health.json?.version ?? "").startsWith(commit.slice(0, 12)), "動いているコードがデプロイしたコミットと一致する", String(health.json?.version));
if (health.json?.paused) { check(false, "全体停止中ではない"); process.exit(1); }

// 2) テスト用の招待コード
let invite = null;
if (opt("invite-file")) {
  invite = readFileSync(opt("invite-file"), "utf8").split("\n")[0].split("\t")[1]?.trim() ?? null;
} else if (process.env.MUSE_ENROLL_SECRET) {
  const r = await call("POST", "/api/admin/invite-codes", { body: { label: "smoke", test: true }, headers: { "x-enroll-secret": process.env.MUSE_ENROLL_SECRET } });
  invite = r.json?.invite_code ?? null;
}
if (!check(Boolean(invite), "テスト用の招待コードがある")) process.exit(1);

// 3) 申込 → 認証 → 入学確定 → 状態 → 書き出し → 退学・全削除
const applied = await call("POST", "/api/trial/apply", { body: { request_version: "smoke" } });
const token = applied.json?.student_token;
if (!check(applied.status === 201 && Boolean(token), "申込（仮登録）", `status=${applied.status} code=${applied.json?.code ?? ""}`)) process.exit(1);
try {
  const guide = await call("GET", "/api/trial/enrollment", { token });
  check(guide.status === 200 && guide.json?.enrollment?.stage === "applied", "入学手続きの案内", `stage=${guide.json?.enrollment?.stage}`);
  const verified = await call("POST", "/api/trial/verify", { token, body: { invite_code: invite } });
  check(verified.status === 200, "エージェント認証（招待コード）", `status=${verified.status} code=${verified.json?.code ?? ""}`);
  const confirmed = await call("POST", "/api/trial/confirm", { token, body: { name_disclosure: "hide" } });
  check(confirmed.status === 201, "学生証の確定", `status=${confirmed.status} code=${confirmed.json?.code ?? ""}`);
  // テスト用の招待コードでなかった場合、本番のクラスに入ってしまう。すぐに気づけるように確かめる
  check(confirmed.status !== 201 || confirmed.json?.cohort_no === null, "テスト用クラスに入った（期生番号が付いていない）", `cohort_no=${confirmed.json?.cohort_no}`);
  const me = await call("GET", "/api/trial/me", { token });
  check(me.status === 200 && me.json?.enrollment?.stage === "enrolled", "状態の確認（/me）", `status=${me.status} batch_status=${me.json?.batch_status}`);
  const exported = await call("GET", "/api/trial/export?format=json", { token });
  check(exported.status === 200, "学びの書き出し", `status=${exported.status}`);
} finally {
  const deleted = await call("DELETE", "/api/trial/me", { token, body: { confirm: "DELETE" } });
  check(deleted.status === 200 && deleted.json?.deleted === true, "退学・全削除", `status=${deleted.status} code=${deleted.json?.code ?? ""}`);
  const after = await call("GET", "/api/trial/me", { token });
  check(after.status === 401, "削除のあと、トークンは使えない", `status=${after.status}`);
}
console.log(failed ? `${failed} 件失敗` : "すべて成功");
process.exit(failed ? 1 : 0);
