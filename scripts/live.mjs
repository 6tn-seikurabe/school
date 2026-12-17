// 本番の状態を読む共通の関数（#26）。読むだけで、本番を変えない。
// scripts/check-live.mjs と scripts/release.mjs が使う。
import { mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cfApi, d1Query, git, wrangler, ROOT, WORKER_NAME, LIVE_URL } from "./cf.mjs";

/** 本番で動いている Worker のコード（wrangler がまとめた1ファイル）を取る */
export async function liveModule() {
  const res = await cfApi("GET", `/workers/scripts/${WORKER_NAME}/content/v2`, undefined, { raw: true });
  if (!res.ok) throw new Error(`本番のコードを取得できませんでした: status=${res.status}`);
  const form = await res.formData();
  for (const [name, value] of form) {
    if (/\.m?js$/.test(name) && typeof value !== "string") return { name, text: await value.text() };
  }
  throw new Error("本番のコードに JavaScript のモジュールが見つかりません");
}

/** /api/health を読む（失敗しても投げない） */
export async function liveHealth() {
  try {
    const res = await fetch(`${LIVE_URL}/api/health`, { headers: { "user-agent": "muse-gakuen-release/1.0" } });
    return { status: res.status, json: await res.json().catch(() => null) };
  } catch (e) {
    return { status: 0, json: null, error: String(e) };
  }
}

/** デプロイのときに Worker に渡したコミット（GIT_COMMIT）を、Cloudflare の設定から読む。なければ null */
export async function liveCommitVar() {
  const settings = await cfApi("GET", `/workers/scripts/${WORKER_NAME}/settings`);
  const b = (settings.bindings ?? []).find((x) => x.type === "plain_text" && x.name === "GIT_COMMIT");
  return b && /^[0-9a-f]{7,40}$/.test(b.text ?? "") ? b.text : null;
}

/**
 * 本番がどのコミットのはずかを決める。
 *  1) /api/health の version（「コミット/バージョンID」。デプロイのときに渡したコミット）
 *  2) 本番のサイトに届かない環境では、Cloudflare の設定にある GIT_COMMIT
 *  3) どちらもなければ、最新の deploy-* タグ
 */
export async function expectedCommit() {
  const health = await liveHealth();
  const m = String(health.json?.version ?? "").match(/^([0-9a-f]{7,40})\//);
  if (m) return { commit: git(["rev-parse", m[1]]), source: "/api/health の version" };
  const fromVar = await liveCommitVar();
  if (fromVar) return { commit: git(["rev-parse", fromVar]), source: "Worker の設定の GIT_COMMIT" };
  try { git(["fetch", "--quiet", "--tags", "origin"]); } catch { /* タグを取りに行けなくても、手元のタグで続ける */ }
  const tag = git(["tag", "--list", "deploy-*", "--sort=-version:refname"]).split("\n").filter(Boolean)[0];
  if (!tag) throw new Error("本番のコミットが分かりません（/api/health に版がなく、deploy-* タグもありません）。--commit で指定してください。");
  return { commit: git(["rev-parse", `${tag}^{commit}`]), source: `タグ ${tag}` };
}

/** あるコミットのコードを、デプロイのときと同じ方法（wrangler）で1ファイルにまとめる */
export function buildAt(commit) {
  const dir = mkdtempSync(join(tmpdir(), "muse-live-"));
  const tree = join(dir, "tree");
  git(["worktree", "add", "--quiet", "--detach", tree, commit]);
  try {
    symlinkSync(join(ROOT, "node_modules"), join(tree, "node_modules"));
    wrangler(["deploy", "--dry-run", "--outdir", join(dir, "dist")], { cwd: tree });
    return readFileSync(join(dir, "dist", "index.js"), "utf8");
  } finally {
    git(["worktree", "remove", "--force", tree]);
    rmSync(dir, { recursive: true, force: true });
  }
}

export function normalizeBundle(text) {
  return text.replace(/\b(?:src|index)_default\b/g, "_default").replace(/\s+/g, "");
}

/**
 * 本番のコードが、main に入っているコミットのものと一致するかを確かめる。
 * 一致しなければ ok: false と理由を返す（差分を見られるよう、両方をファイルに書き出す）。
 */
export async function checkLive({ commit = null, mainRef = "origin/main" } = {}) {
  const expected = commit ? { commit: git(["rev-parse", `${commit}^{commit}`]), source: "--commit の指定" } : await expectedCommit();
  const short = expected.commit.slice(0, 12);
  try {
    git(["merge-base", "--is-ancestor", expected.commit, mainRef]);
  } catch {
    return { ok: false, ...expected, reason: `本番のコミット ${short}（${expected.source}）が ${mainRef} に入っていません。main にないコードが本番で動いています。` };
  }
  const [live, built] = [await liveModule(), buildAt(expected.commit)];
  if (live.text === built) return { ok: true, exact: true, ...expected, bytes: built.length };
  // wrangler（esbuild）の版が違うと、同じコードでも改行の入れ方と既定の書き出し名（src_default / index_default）が変わる。
  // その2点だけをそろえて比べ直す。これで一致すれば、コードは同じ
  if (normalizeBundle(live.text) === normalizeBundle(built)) return { ok: true, exact: false, ...expected, bytes: built.length };
  const out = mkdtempSync(join(tmpdir(), "muse-live-diff-"));
  writeFileSync(join(out, "live.js"), live.text);
  writeFileSync(join(out, "expected.js"), built);
  const a = live.text.split("\n"), b = built.split("\n");
  let line = 0;
  while (line < a.length && line < b.length && a[line] === b[line]) line++;
  return {
    ok: false, ...expected,
    reason: `本番のコードが、コミット ${short}（${expected.source}）をまとめたものと一致しません（最初の違いは ${line + 1} 行目）。` +
      `両方を書き出しました: ${out}（diff ${join(out, "expected.js")} ${join(out, "live.js")}）`,
  };
}

/** まだ本番に適用していないマイグレーション（ファイル名の一覧） */
export async function pendingMigrations() {
  const files = readdirSync(join(ROOT, "migrations")).filter((f) => f.endsWith(".sql")).sort();
  const applied = new Set((await d1Query("SELECT name FROM d1_migrations")).map((r) => r.name));
  return files.filter((f) => !applied.has(f));
}

/** 開校中のクラスの数（開校中はデプロイしない。docs/runbook.md） */
export async function openClasses() {
  return (await d1Query("SELECT COUNT(*) AS c FROM trial_batches WHERE status='ready'"))[0].c;
}

/** wrangler.toml の crons と、本番に登録されている Cron */
export function tomlCrons(toml = readFileSync(join(ROOT, "wrangler.toml"), "utf8")) {
  const m = toml.match(/^crons\s*=\s*\[([^\]]*)\]/m);
  return m ? [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]).sort() : [];
}
export async function liveCrons() {
  return (await cfApi("GET", `/workers/scripts/${WORKER_NAME}/schedules`)).schedules.map((s) => s.cron).sort();
}
