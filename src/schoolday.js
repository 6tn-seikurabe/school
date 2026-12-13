// 登校日・週・開始分の計算
// 学園の時間は JST。Cron は UTC で動く（月水金 8:00 JST = 前日 23:00 UTC）ため、
// UTC の日付をそのまま使うと登校日が1日ずれる。日付は必ずここを通す。

const JST_OFFSET_MS = 9 * 60 * 60 * 1000;

/** JST の日付（YYYY-MM-DD） */
export function schoolDay(time = Date.now()) {
  return new Date(Number(time) + JST_OFFSET_MS).toISOString().slice(0, 10);
}

/** JST の週の月曜日（YYYY-MM-DD）。クラス週次予算のキーに使う */
export function schoolWeek(time = Date.now()) {
  const d = new Date(Number(time) + JST_OFFSET_MS);
  const dow = (d.getUTCDay() + 6) % 7; // 月=0 … 日=6
  d.setUTCDate(d.getUTCDate() - dow);
  return d.toISOString().slice(0, 10);
}

/**
 * クラスごとの登校開始分（0〜59）。
 * クラスIDのハッシュ（FNV-1a）から決めるので、同じクラスは毎回同じ分に始まる。
 * 全クラスの一斉実行を避け、負荷とコストの山を作らない（docs/scaling.md の1）。
 */
export function startMinute(classId) {
  let h = 0x811c9dc5;
  for (const ch of String(classId)) {
    h ^= ch.codePointAt(0);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h % 60;
}
