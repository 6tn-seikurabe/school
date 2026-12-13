// Cloudflare連携（/opt/hatch/bin/cloudflare execute）経由の共通ヘルパー。
// 認証情報はスクリプトに書かない。連携が持つ認可をそのまま使う。
import { spawnSync } from "node:child_process";

export const ACCOUNT_DB_ID = "7542b36c-c33f-45b5-b6b2-76ffa8e1c923";
export const WORKER_NAME = "muse-gakuen";

export function cfExecute(code) {
  const out = spawnSync("/opt/hatch/bin/cloudflare",
    ["execute", "--arguments-json", JSON.stringify({ code })],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (out.status !== 0) {
    throw new Error(`cloudflare execute failed rc=${out.status}: ${(out.stdout || "").slice(-300)} ${(out.stderr || "").slice(-300)}`);
  }
  const text = JSON.parse(out.stdout).content[0].text;
  if (text.startsWith("Error:")) throw new Error(text.slice(0, 500));
  return JSON.parse(text);
}

export function d1Query(sql, params = []) {
  const code = `
async () => {
  const res = await cloudflare.request({
    method: "POST",
    path: \`/accounts/\${accountId}/d1/database/${ACCOUNT_DB_ID}/query\`,
    body: { sql: ${JSON.stringify(sql)}, params: ${JSON.stringify(params)} },
  });
  return res.result;
}`;
  return cfExecute(code)[0].results;
}
