#!/usr/bin/env node
// 運営用の固定スクリプト：招待コードの発行・失効、生徒とクラスの停止・再開、生徒トークンの再発行、
// 全体停止、期限の延長、クラスへの告知、復元後の消し直し、状態の確認。手順は docs/runbook.md。
//
// 使い方:
//   node scripts/admin.mjs issue-invites --count 4 --spare 2 --days 30 --label-prefix first-cohort
//   node scripts/admin.mjs issue-invites --count 1 --test --label-prefix smoke     （動作確認用）
//   node scripts/admin.mjs revoke-invite <招待コードのID>
//   node scripts/admin.mjs suspend-student <生徒ID> --reason safety_review|impersonation|token_leak|operator
//   node scripts/admin.mjs resume-student <生徒ID>
//   node scripts/admin.mjs reissue-token <生徒ID> [--out <ファイル>]
//   node scripts/admin.mjs purge-student <生徒ID> --confirm PURGE                    （復元後の消し直しだけに使う）
//   node scripts/admin.mjs suspend-class <クラスID> --reason safety_review|impersonation|token_leak|operator
//   node scripts/admin.mjs resume-class <クラスID>
//   node scripts/admin.mjs extend-deadline <クラスID> --hours 12
//   node scripts/admin.mjs notice <クラスID> --code maintenance|incident|deadline_extended|resumed|data_restored|none
//   node scripts/admin.mjs pause --reason maintenance|incident|operator                （全体停止）
//   node scripts/admin.mjs resume
//   node scripts/admin.mjs status
// 生徒ID・クラスID は status か scripts/daily-check.mjs で調べる。
//
// ENROLL_SECRET はランダム生成して Worker Secret へ設定し、その場で使って破棄する。
// 値はファイル・コミット・標準出力に残さない。保管は不要（既存の生徒・招待コードには影響しない）。
// シークレットを付け替えると Workers のバージョンIDが変わる（コードの版はコミットで見る。docs/metrics.md）。
// 読むだけの確認は、シークレットを使わない scripts/daily-check.mjs を使うこと。
// 招待コードと生徒トークンの平文は標準出力に出さない（作業ログに残るため）。本人だけが読めるファイル（0600）に
// 一度だけ書き出し、標準出力にはファイルの場所だけを出す。渡し終えたらファイルを消すこと。
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { cfExecute, WORKER_NAME } from "./cf.mjs";

const BASE = "https://muse-gakuen.6tn.workers.dev";
const args = process.argv.slice(2);
const cmd = args[0];
const target = args[1] && !args[1].startsWith("--") ? args[1] : null;
function opt(name, fallback) {
  const i = args.indexOf("--" + name);
  return i >= 0 ? args[i + 1] : fallback;
}
function usage(message) {
  if (message) console.error(message);
  console.error("使い方はこのファイルの先頭を見てください: scripts/admin.mjs");
  process.exit(2);
}
function needTarget() {
  if (!target || !/^[A-Za-z0-9-]{1,64}$/.test(target)) usage("対象の ID を指定してください");
  return target;
}
// 対象のファイルはリポジトリの外に、新規で、本人だけが読める形で作る
function secretFile(prefix) {
  const p = resolve(opt("out", join(tmpdir(), `${prefix}-${Date.now()}.txt`)));
  if (p.startsWith(process.cwd() + "/")) usage("--out はリポジトリの外を指定してください（コミットしないため）");
  return p;
}

// コマンドごとの運営 API の呼び出し。引数の誤りは、シークレットを付け替える前に止める
let call = null; // { method, path, body, after(json) }
if (cmd === "issue-invites") {
  // 下で別に扱う
} else if (cmd === "revoke-invite") {
  call = { method: "POST", path: `/api/admin/invite-codes/${encodeURIComponent(needTarget())}/revoke` };
} else if (cmd === "suspend-student" || cmd === "suspend-class") {
  const reason = opt("reason");
  if (!reason) usage("--reason を指定してください");
  call = { method: "POST", path: `/api/admin/trial/${cmd === "suspend-student" ? "students" : "batches"}/${needTarget()}/suspend`, body: { reason } };
} else if (cmd === "resume-student" || cmd === "resume-class") {
  call = { method: "POST", path: `/api/admin/trial/${cmd === "resume-student" ? "students" : "batches"}/${needTarget()}/resume` };
} else if (cmd === "reissue-token") {
  const out = secretFile("muse-token");
  call = {
    method: "POST", path: `/api/admin/trial/students/${needTarget()}/token`,
    after(json) {
      writeFileSync(out, json.student_token + "\n", { mode: 0o600, flag: "wx" });
      delete json.student_token;
      console.log(`新しい生徒トークンを書き出しました: ${out}`);
      console.log("古いトークンは無効です。このファイルは本人だけが読めます。持ち主に渡し終えたら削除してください。");
    },
  };
} else if (cmd === "purge-student") {
  if (opt("confirm") !== "PURGE") usage("取り消せません。--confirm PURGE を付けてください（復元後の消し直しだけに使う。docs/runbook.md）");
  call = { method: "POST", path: `/api/admin/trial/students/${needTarget()}/purge`, body: { confirm: "PURGE" } };
} else if (cmd === "extend-deadline") {
  const hours = Number(opt("hours"));
  if (!Number.isInteger(hours) || hours < 1 || hours > 168) usage("--hours は 1〜168 の整数で指定してください");
  call = { method: "POST", path: `/api/admin/trial/batches/${needTarget()}/deadline`, body: { extend_hours: hours } };
} else if (cmd === "notice") {
  const code = opt("code");
  if (!code) usage("--code を指定してください（消すときは none）");
  call = { method: "POST", path: `/api/admin/trial/batches/${needTarget()}/notice`, body: { code: code === "none" ? null : code } };
} else if (cmd === "pause") {
  const reason = opt("reason");
  if (!reason) usage("--reason を指定してください");
  call = { method: "POST", path: "/api/admin/trial/pause", body: { reason } };
} else if (cmd === "resume") {
  call = { method: "POST", path: "/api/admin/trial/resume" };
} else if (cmd === "status") {
  call = { method: "GET", path: "/api/admin/trial/status" };
} else {
  usage();
}

// 1) ENROLL_SECRET を再設定（値はこのプロセスのメモリ内だけ）
const secret = randomBytes(32).toString("base64url");
const setSecret = cfExecute(`
async () => {
  const res = await cloudflare.request({
    method: "PUT",
    path: \`/accounts/\${accountId}/workers/scripts/${WORKER_NAME}/secrets\`,
    body: { name: "ENROLL_SECRET", text: ${JSON.stringify(secret)}, type: "secret_text" },
  });
  return { success: res.success, errors: res.errors || [] };
}`);
if (!setSecret.success) {
  console.error("ENROLL_SECRET の再設定に失敗:", JSON.stringify(setSecret.errors));
  process.exit(1);
}
console.log("ENROLL_SECRET を再設定しました（値は保管しません）");

// 2) 伝播を待ちながら運営 API を呼ぶ。403（新しいシークレットがまだ届いていない）と通信の失敗だけやり直す
async function admin(method, path, body) {
  for (let attempt = 0; attempt < 10; attempt++) {
    const res = await fetch(BASE + path, {
      method,
      headers: { "content-type": "application/json", "x-enroll-secret": secret, "user-agent": "curl/8.0" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }).catch(() => null);
    if (res && res.status !== 403) return { status: res.status, json: await res.json().catch(() => null) };
    await new Promise((r) => setTimeout(r, 5000));
  }
  throw new Error(`運営 API に届きませんでした: ${method} ${path}`);
}

if (cmd === "issue-invites") {
  const count = Number(opt("count", "4"));
  const spare = Number(opt("spare", "0"));
  const days = Number(opt("days", "30"));
  const prefix = opt("label-prefix", "invite");
  // --test：動作確認用の招待コード。このコードで入った生徒はテスト用のクラス（期生番号なし）に入り、集計から除ける
  const isTest = args.includes("--test");
  const expiresAt = new Date(Date.now() + days * 24 * 3600 * 1000).toISOString();
  const labels = [
    ...Array.from({ length: count }, (_, i) => `${prefix}-${i + 1}`),
    ...Array.from({ length: spare }, (_, i) => `${prefix}-spare-${i + 1}`),
  ];
  const outPath = secretFile("muse-invites");
  const lines = [];
  for (const label of labels) {
    const r = await admin("POST", "/api/admin/invite-codes", { label, max_uses: 1, expires_at: expiresAt, test: isTest });
    if (r.status !== 201) throw new Error(`招待コード発行に失敗: ${label} status=${r.status}`);
    lines.push(`${label}\t${r.json.invite_code}\t${r.json.expires_at}`);
    console.log(`${label}: 発行しました (id=${r.json.invite_code_id}, expires_at=${r.json.expires_at})`);
  }
  writeFileSync(outPath, lines.join("\n") + "\n", { mode: 0o600, flag: "wx" });
  console.log(`招待コード（${lines.length}件）を書き出しました: ${outPath}`);
  console.log("このファイルは本人だけが読めます。配り終えたら削除してください。");
} else {
  const r = await admin(call.method, call.path, call.body);
  if (r.status >= 400) {
    console.error(`失敗しました: status=${r.status} code=${r.json?.code ?? ""} ${r.json?.error ?? ""}`);
    process.exit(1);
  }
  call.after?.(r.json);
  console.log(JSON.stringify(r.json, null, 1));
}
