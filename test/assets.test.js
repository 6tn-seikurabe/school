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

// #68 フォントは自前で配信する。外部のフォント配信を読み込むと、訪問者の接続元が第三者に渡る
test("LP は外部のフォント・スタイル・スクリプトを読み込まない", () => {
  const html = readFileSync(root + "index.html", "utf8");
  const external = [...html.matchAll(/<(?:link|script)\b[^>]*\b(?:href|src)="(https?:\/\/[^"]+)"/g)].map((m) => m[1])
    .concat([...html.matchAll(/url\(\s*["']?(https?:\/\/[^"')]+)/g)].map((m) => m[1]))
    .concat([...html.matchAll(/@import\s+["']?(https?:\/\/[^"';]+)/g)].map((m) => m[1]));
  assert.deepEqual(external, []);
  assert.ok(!/fonts\.(?:googleapis|gstatic)\.com/.test(html));
});

test("LP が使うフォントのファイルとライセンスが public/fonts/ にある", () => {
  const html = readFileSync(root + "index.html", "utf8");
  const fonts = [...new Set([...html.matchAll(/["'(]\/(fonts\/[^"')]+\.woff2)/g)].map((m) => m[1]))];
  assert.equal(fonts.length, 4);
  assert.deepEqual(fonts.filter((p) => !existsSync(root + p)), []);
  // woff2 の先頭4バイトは "wOF2"
  for (const p of fonts) assert.equal(readFileSync(root + p).subarray(0, 4).toString("latin1"), "wOF2", p);
  for (const lic of ["fonts/OFL-ShipporiMincho.txt", "fonts/OFL-NotoSansJP.txt"]) assert.ok(existsSync(root + lic), lic);
});

test("LP の文字はすべて、切り出したフォントに入っている", () => {
  const html = readFileSync(root + "index.html", "utf8");
  const charset = new Set(readFileSync(new URL("../scripts/font-charset.txt", import.meta.url), "utf8"));
  // どの書体にも元から無い記号（これまでも端末のフォントで表示されていたもの）
  const known = new Set(["≒", "◯"]);
  const missing = [...new Set(html)].filter((c) => c.trim() && !charset.has(c) && !known.has(c));
  assert.deepEqual(missing, [], "LP の文言を変えたら `python3 scripts/build-fonts.py <元フォントのフォルダ>` でフォントを作り直してください");
});
