#!/usr/bin/env node
// ミューズ学園 Worker + 静的アセットのデプロイ（固定スクリプト）
// 使い方: node scripts/deploy.mjs
// - src/ のモジュールを1ファイルに束ねてPUTする（リポジトリ構成は不変）
// - public/ のアセットはハッシュで差分アップロードし、Content-Typeを付ける
// - Secret（SESSION_SECRET / ENROLL_SECRET）は keep_bindings で維持し、値は読まない
// - Cron・D1バインディング・キュー・run_worker_first を維持する
// - キューのコンシューマ登録はスクリプトとは別管理（初回は wrangler deploy か API で登録）
import { createHash } from "node:crypto";
import { execSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cfExecute, ACCOUNT_DB_ID, WORKER_NAME } from "./cf.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function loadModule(p) {
  return readFileSync(join(root, p), "utf8")
    .replace(/^import .*;\n/gm, "")
    .replace(/^export (async function|function|const) /gm, "$1 ");
}
const bundle = ["src/scrub.js", "src/gon.js", "src/token.js", "src/schoolday.js", "src/budget.js", "src/batch.js", "src/metrics.js", "src/trial.js", "src/ops.js", "src/index.js"]
  .map(loadModule).join("\n");
new Function(bundle.replace("export default", "return")); // 構文チェック
// 動いているコードのコミット（計測の版と /api/health に出る。npm run deploy と同じ値）
const gitCommit = execSync("git rev-parse --short=12 HEAD", { cwd: root, encoding: "utf8" }).trim();

const manifest = {};
for (const name of readdirSync(join(root, "public")).sort()) {
  const data = readFileSync(join(root, "public", name));
  manifest["/" + name] = {
    hash: createHash("sha256").update(data).digest("hex").slice(0, 32),
    size: data.length,
  };
}
const session = cfExecute(`
async () => {
  const res = await cloudflare.request({
    method: "POST",
    path: \`/accounts/\${accountId}/workers/scripts/${WORKER_NAME}/assets-upload-session\`,
    body: { manifest: ${JSON.stringify(manifest)} },
  });
  return { jwt: res.result.jwt, buckets: res.result.buckets || [] };
}`);
console.log("buckets:", JSON.stringify(session.buckets));
let completionJwt = session.jwt;
if (session.buckets.length) {
  const types = { ".html": "text/html; charset=utf-8", ".webp": "image/webp" };
  const byHash = {};
  for (const [name, meta] of Object.entries(manifest)) {
    const ext = name.slice(name.lastIndexOf("."));
    byHash[meta.hash] = {
      b64: readFileSync(join(root, "public", name.slice(1))).toString("base64"),
      type: types[ext] || "application/octet-stream",
    };
  }
  for (const bucket of session.buckets) {
    const parts = bucket.map((h) =>
      `form.append(${JSON.stringify(h)}, new Blob([${JSON.stringify(byHash[h].b64)}], { type: ${JSON.stringify(byHash[h].type)} }), ${JSON.stringify(h)});`
    ).join("\n");
    const upload = cfExecute(`
async () => {
  const form = new FormData();
  ${parts}
  const res = await fetch(\`https://api.cloudflare.com/client/v4/accounts/\${accountId}/workers/assets/upload?base64=true\`, {
    method: "POST",
    headers: { Authorization: "Bearer " + ${JSON.stringify(session.jwt)} },
    body: form,
  });
  const parsed = await res.json().catch(() => null);
  return { status: res.status, success: parsed?.success ?? null, jwt: parsed?.result?.jwt || null, errors: parsed?.errors || null };
}`);
    console.log("upload:", upload.status, upload.success, JSON.stringify(upload.errors));
    if (upload.jwt) completionJwt = upload.jwt;
  }
}
const gz = gzipSync(Buffer.from(bundle), { level: 9 }).toString("base64");
const put = cfExecute(`
async () => {
  const bin = atob(${JSON.stringify(gz)});
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  const codeText = await new Response(stream).text();
  const metadata = {
    main_module: "worker.js",
    compatibility_date: "2026-12-01",
    bindings: [
      { type: "d1", name: "DB", id: "${ACCOUNT_DB_ID}" },
      { type: "assets", name: "ASSETS" },
      // 登校バッチのキュー（なくても batch.js はその場で順に処理するので止まらない）
      { type: "queue", name: "SCHOOL_QUEUE", queue_name: "muse-gakuen-school-day" },
      { type: "version_metadata", name: "CF_VERSION_METADATA" },
      { type: "plain_text", name: "GIT_COMMIT", text: ${JSON.stringify(gitCommit)} },
    ],
    observability: { enabled: true },
    keep_bindings: ["secret_text"],
    assets: { jwt: ${JSON.stringify(completionJwt)}, config: { run_worker_first: true } },
  };
  const form = new FormData();
  form.append("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }));
  form.append("worker.js", new Blob([codeText], { type: "application/javascript+module" }), "worker.js");
  const res = await cloudflare.request({
    method: "PUT",
    path: \`/accounts/\${accountId}/workers/scripts/${WORKER_NAME}\`,
    body: form,
  });
  return { success: res.success, modified_on: res.result?.modified_on || null, errors: res.errors || [] };
}`);
console.log("put:", JSON.stringify(put));
if (!put.success) process.exit(1);
