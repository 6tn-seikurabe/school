// テスト用：node:sqlite で D1 互換の最小アダプタを作り、migrations/ を適用する
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const MIGRATIONS = new URL("../migrations/", import.meta.url).pathname;

class Stmt {
  constructor(db, sql, args = []) { this.db = db; this.sql = sql; this.args = args; }
  bind(...args) { return new Stmt(this.db, this.sql, args); }
  async first() { return this.db.prepare(this.sql).get(...this.args) ?? null; }
  async all() { return { results: this.db.prepare(this.sql).all(...this.args) }; }
  async run() {
    const r = this.db.prepare(this.sql).run(...this.args);
    return { success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
  }
}

export function createD1() {
  const db = new DatabaseSync(":memory:");
  for (const f of readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort()) {
    db.exec(readFileSync(join(MIGRATIONS, f), "utf8"));
  }
  return {
    prepare: (sql) => new Stmt(db, sql),
    // D1 の batch はトランザクションとして全件成功か全件失敗
    async batch(stmts) {
      db.exec("BEGIN");
      try {
        const out = [];
        for (const st of stmts) out.push(await st.run());
        db.exec("COMMIT");
        return out;
      } catch (e) { db.exec("ROLLBACK"); throw e; }
    },
    raw: db,
  };
}

export function fakeQueue() {
  const sent = [];
  return { sent, async sendBatch(msgs) { sent.push(...msgs); } };
}
