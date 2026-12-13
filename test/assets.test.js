// LP が参照する静的アセットがリポジトリにあることを確かめる。
// デプロイは public/ の中身で本番のアセットを置き換えるため、欠けると本番から消える（#23）。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";

const root = new URL("../public/", import.meta.url).pathname;

test("LP が参照する同一サイトのアセットがすべて public/ にある", () => {
  const html = readFileSync(root + "index.html", "utf8");
  const refs = [...html.matchAll(/(?:src|href)="\/([^"#?]+\.(?:webp|png|jpe?g|svg|ico|css|js))"/g)].map((m) => m[1]);
  assert.ok(refs.length > 0);
  const missing = [...new Set(refs)].filter((p) => !existsSync(root + p));
  assert.deepEqual(missing, []);
});
