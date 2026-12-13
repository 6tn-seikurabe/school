// scripts/deploy.mjs は src/ を import/export を剥がして1ファイルに連結してデプロイする。
// 連結後に同名の関数があると後勝ちで黙って上書きされるため、ここで検出する。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const root = new URL("../", import.meta.url).pathname;
const deploy = readFileSync(root + "scripts/deploy.mjs", "utf8");
const files = JSON.parse(deploy.match(/const bundle = (\[[^\]]+\])/)[1]);

test("デプロイ用の連結対象に src/ の全モジュールが入っている", async () => {
  const { readdirSync } = await import("node:fs");
  const all = readdirSync(root + "src").filter((f) => f.endsWith(".js")).map((f) => `src/${f}`).sort();
  assert.deepEqual([...files].sort(), all);
  assert.equal(files.at(-1), "src/index.js", "export default を持つ index.js は最後");
});

test("連結後のトップレベル名が重複しない", () => {
  const names = files.flatMap((f) =>
    [...readFileSync(root + f, "utf8").matchAll(/^(?:export )?(?:async function|function|const|let|class) ([A-Za-z_$][\w$]*)/gm)]
      .map((m) => m[1]));
  const dup = names.filter((n, i) => names.indexOf(n) !== i);
  assert.deepEqual(dup, []);
});

test("連結後のコードが構文として正しい", () => {
  const bundle = files.map((f) => readFileSync(root + f, "utf8")
    .replace(/^import .*;\n/gm, "")
    .replace(/^export (async function|function|const) /gm, "$1 ")).join("\n");
  assert.doesNotThrow(() => new Function(bundle.replace("export default", "return")));
});
