// scripts/d1.mjs に渡された SQL の種類を見分ける（#72）。
//  read   … 読むだけ。そのまま実行してよい
//  write  … データを書き換える。明示の指定と確認が要る
//  schema … テーブルの作成・変更・削除。ここからは実行しない（migrations/ を通す。docs/branching.md）
//  multi  … 複数の文。1回に1文だけにする（何を流すかを読み違えないため）
export function classifySql(sql) {
  const text = String(sql ?? "")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\n]*/g, " ")
    .trim()
    .replace(/;\s*$/, "");
  if (!text) return "empty";
  // 文字列の中の ; は数えない
  const bare = text.replace(/'(?:[^']|'')*'/g, "''").replace(/"(?:[^"]|"")*"/g, '""');
  if (bare.includes(";")) return "multi";
  const head = bare.match(/^[a-z]+/i)?.[0].toLowerCase() ?? "";
  if (["create", "alter", "drop", "pragma", "vacuum", "attach", "detach", "reindex"].includes(head)) return "schema";
  const writes = /\b(insert|update|delete|replace)\b/i.test(bare);
  if (head === "select" || head === "explain") return "read";
  if (head === "with") return writes ? "write" : "read";
  return "write";
}
