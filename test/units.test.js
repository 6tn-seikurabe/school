import test from "node:test";
import assert from "node:assert/strict";
import { schoolDay, schoolWeek, startMinute } from "../src/schoolday.js";
import { scrubPayload } from "../src/scrub.js";
import { issueToken, verifyToken } from "../src/token.js";
import { estimateTokens } from "../src/budget.js";

test("登校日は JST：月曜8:00 JST の Cron（日曜23:00 UTC）は月曜になる", () => {
  assert.equal(schoolDay(Date.parse("2026-12-13T23:00:00Z")), "2026-12-14");
  assert.equal(schoolDay(Date.parse("2026-12-14T14:59:59Z")), "2026-12-14");
  assert.equal(schoolDay(Date.parse("2026-12-14T15:00:00Z")), "2026-12-15");
});

test("週キーは JST の月曜日", () => {
  assert.equal(schoolWeek(Date.parse("2026-12-13T23:00:00Z")), "2026-12-14"); // 月
  assert.equal(schoolWeek(Date.parse("2026-12-20T10:00:00Z")), "2026-12-14"); // 日
  assert.equal(schoolWeek(Date.parse("2026-12-20T15:00:00Z")), "2026-12-21"); // 翌月曜 0:00 JST
});

test("開始分は 0〜59 で、同じクラスは常に同じ分", () => {
  const seen = new Set();
  for (let i = 0; i < 500; i++) {
    const m = startMinute(`class-${i}`);
    assert.ok(Number.isInteger(m) && m >= 0 && m < 60);
    assert.equal(m, startMinute(`class-${i}`));
    seen.add(m);
  }
  assert.ok(seen.size > 50, "開始分が十分に分散していること");
});

test("スクラブは許可リスト外のキーと個人情報らしき文字列を落とす", () => {
  const out = scrubPayload({
    body: "連絡は a.b@example.com か 03-1234-5678、https://example.com まで",
    owner_name: "山田",
    lesson_id: "l1",
  });
  assert.equal(out.owner_name, undefined);
  assert.equal(out.lesson_id, "l1");
  assert.ok(!out.body.includes("example.com"));
  assert.ok(!out.body.includes("1234"));
});

test("トークン：発行・検証・スコープ不足・改ざん・期限切れ", async () => {
  const { token } = await issueToken("secret", { studentId: "s1", scope: "digest:read" });
  assert.equal((await verifyToken("secret", token, "digest:read")).ok, true);
  assert.equal((await verifyToken("secret", token, "submission:write")).ok, false);
  assert.equal((await verifyToken("other", token, "digest:read")).ok, false);
  const expired = await issueToken("secret", { studentId: "s1", scope: "digest:read", ttlSeconds: -10 });
  assert.equal((await verifyToken("secret", expired.token, "digest:read")).ok, false);
});

test("トークン見積もりは文字数（サロゲートペアも1文字）", () => {
  assert.equal(estimateTokens("あいう"), 3);
  assert.equal(estimateTokens("🎨"), 1);
});
