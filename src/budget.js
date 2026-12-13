// Token 予算のサーバー側ハードキャップ（docs/architecture.md 原則4）
// 実測ではなく設計値。日本語は概ね1文字≒1トークン以下なので、文字数で保守的に見積もる。

export const BUDGET = {
  // 1体・1登校あたり：入力 6k ＋ 出力 1.5k
  studentDay: 7500,
  // 1クラス・1週あたり：約27万（12体 × 週3回 × 7.5k）
  classWeek: 270000,
};

/** 文字列（または JSON 化できる値）のトークン数を保守的に見積もる */
export function estimateTokens(value) {
  const s = typeof value === "string" ? value : JSON.stringify(value ?? "");
  return [...s].length;
}

/** 現在の使用量（行がなければ 0） */
export async function usedBudget(env, scope, key) {
  if (!env.DB) return 0;
  const row = await env.DB.prepare(
    "SELECT used FROM token_budgets WHERE scope=?1 AND key=?2"
  ).bind(scope, key).first();
  return row?.used ?? 0;
}

/**
 * 予算を消費する。上限を超える場合は消費せず ok:false を返す（原子的）。
 * DB なしの開発環境では数えない。
 */
export async function chargeBudget(env, scope, key, amount, cap) {
  if (!env.DB) return { ok: true, used: 0 };
  if (amount > cap) return { ok: false, used: await usedBudget(env, scope, key) };
  const row = await env.DB.prepare(
    `INSERT INTO token_budgets (scope, key, used) VALUES (?1, ?2, ?3)
     ON CONFLICT(scope, key) DO UPDATE SET used = used + ?3 WHERE used + ?3 <= ?4
     RETURNING used`
  ).bind(scope, key, amount, cap).first();
  if (!row) return { ok: false, used: await usedBudget(env, scope, key) };
  return { ok: true, used: row.used };
}
