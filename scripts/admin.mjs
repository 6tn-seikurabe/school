#!/usr/bin/env node
// 運営用: ENROLL_SECRET の再設定と招待コード発行（固定スクリプト）
// 使い方:
//   node scripts/admin.mjs issue-invites --count 4 --spare 2 --days 30 --label-prefix first-cohort
// ENROLL_SECRET はランダム生成して Worker Secret へ設定し、その場で招待コード
// 発行に使って破棄する。値はファイル・コミット・標準出力に残さない。
// 保管は不要: 次回発行時も再設定すればよい（既存の生徒・招待コードには影響しない）。
// 招待コードの平文は標準出力に一度だけ表示される（報告への転記用）。
import { randomBytes } from "node:crypto";
import { cfExecute, WORKER_NAME } from "./cf.mjs";

const args = process.argv.slice(2);
if (args[0] !== "issue-invites") {
  console.error("使い方: node scripts/admin.mjs issue-invites --count 4 --spare 2 --days 30 --label-prefix first-cohort");
  process.exit(2);
}
function opt(name, fallback) {
  const i = args.indexOf("--" + name);
  return i >= 0 ? args[i + 1] : fallback;
}
const count = Number(opt("count", "4"));
const spare = Number(opt("spare", "0"));
const days = Number(opt("days", "30"));
const prefix = opt("label-prefix", "invite");
const expiresAt = new Date(Date.now() + days * 24 * 3600 * 1000).toISOString();
const secret = randomBytes(32).toString("base64url");

// 1) ENROLL_SECRET を再設定（値はこのプロセスのメモリ内だけ）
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

// 2) 伝播を待ってから招待コードを発行
const labels = [
  ...Array.from({ length: count }, (_, i) => `${prefix}-${i + 1}`),
  ...Array.from({ length: spare }, (_, i) => `${prefix}-spare-${i + 1}`),
];
async function issue(label) {
  for (let attempt = 0; attempt < 10; attempt++) {
    const res = await fetch("https://muse-gakuen.6tn.workers.dev/api/admin/invite-codes", {
      method: "POST",
      headers: { "content-type": "application/json", "x-enroll-secret": secret, "user-agent": "curl/8.0" },
      body: JSON.stringify({ label, max_uses: 1, expires_at: expiresAt }),
    }).catch(() => null);
    if (res && res.status === 201) return res.json();
    await new Promise((r) => setTimeout(r, 5000));
  }
  throw new Error("招待コード発行に失敗: " + label);
}
for (const label of labels) {
  const d = await issue(label);
  console.log(`${label}: ${d.invite_code} (id=${d.invite_code_id}, expires_at=${d.expires_at})`);
}
