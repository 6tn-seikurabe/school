// Cloudflare API の共通ヘルパー（#26）。
// 認証は環境変数 CLOUDFLARE_API_TOKEN と CLOUDFLARE_ACCOUNT_ID（wrangler と同じ）。値はスクリプトに書かない・表示しない。
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const ACCOUNT_DB_ID = "7542b36c-c33f-45b5-b6b2-76ffa8e1c923";
export const WORKER_NAME = "muse-gakuen";
export const DB_NAME = "muse-gakuen";
export const LIVE_URL = "https://muse-gakuen.6tn.workers.dev";

function credentials() {
  const token = process.env.CLOUDFLARE_API_TOKEN;
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!token || !account) {
    throw new Error("環境変数 CLOUDFLARE_API_TOKEN と CLOUDFLARE_ACCOUNT_ID が必要です（wrangler と同じもの）。");
  }
  return { token, account };
}

/** アカウント配下の API を呼ぶ。path は /workers/... や /d1/... 。raw: true なら Response をそのまま返す */
export async function cfApi(method, path, body, { raw = false } = {}) {
  const { token, account } = credentials();
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (raw) return res;
  const json = await res.json().catch(() => null);
  if (!res.ok || !json?.success) {
    throw new Error(`Cloudflare API が失敗しました: ${method} ${path} status=${res.status} ${JSON.stringify(json?.errors ?? []).slice(0, 300)}`);
  }
  return json.result;
}

/** 本番 D1 に1文を流す */
export async function d1Query(sql, params = []) {
  const result = await cfApi("POST", `/d1/database/${ACCOUNT_DB_ID}/query`, { sql, params });
  return result[0].results;
}

/** Worker のシークレットを設定する（値は返さない・表示しない） */
export async function putSecret(name, text) {
  await cfApi("PUT", `/workers/scripts/${WORKER_NAME}/secrets`, { name, text, type: "secret_text" });
}

/** リポジトリで wrangler を動かす（利用状況の送信はしない） */
export function wrangler(args, { cwd = ROOT, stdio = "pipe" } = {}) {
  return execFileSync("npx", ["wrangler", ...args], {
    cwd, stdio, encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "true" },
  });
}
export function git(args, { cwd = ROOT } = {}) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}
