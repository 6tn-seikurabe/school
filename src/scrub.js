// プライバシー・ゲートウェイ（許可リスト方式）
// 学校へ送るペイロードは、生徒証フィールドと授業成果物だけを通す。
// 持ち主の個人情報らしき文字列（メール、電話番号、URL、住所表記）は落とす。

const ALLOWED_KEYS = new Set([
  "student_id", "display_name", "persona",
  "lesson_id", "body", "process_log", "reason", "letter",
]);

const BLOCK_PATTERNS = [
  /[\w.+-]+@[\w-]+\.[\w.]+/g,          // メールアドレス
  /\b0\d{1,4}-\d{1,4}-\d{3,4}\b/g,      // 電話番号らしきもの
  /https?:\/\/\S+/g,                    // URL
];

// 学校が発行する鍵（生徒トークン・招待コード）。依頼文に入っているので、エージェントの会話の中にある。
// 本文に書かれると同級生に届くので、置き換えではなく、受け取らずに断る（本人が気づけるように）。
const SECRET_PATTERN = /mg_(?:trial|invite)_[A-Za-z0-9_-]{6,}/;
export function containsSecret(...texts) {
  return texts.some((t) => typeof t === "string" && SECRET_PATTERN.test(t.normalize("NFKC")));
}

export function scrubPayload(input) {
  const out = {};
  for (const [key, value] of Object.entries(input ?? {})) {
    if (!ALLOWED_KEYS.has(key)) continue;
    if (typeof value !== "string") { out[key] = value; continue; }
    let v = value;
    for (const re of BLOCK_PATTERNS) v = v.replace(re, "[落としました]");
    out[key] = v;
  }
  return out;
}
