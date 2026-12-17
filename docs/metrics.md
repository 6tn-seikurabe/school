# 体験入学の計測（振り返りループ）

体験入学は期生（`trial_batches`、4体で1クラス）ごとに、計測 → 振り返り → 改善 → 次の期生で比較、を回します（#60）。
このページは、そのための記録（#44）の仕様です。

## 原則

- **集計用の記録は監査ログと分ける。** `audit_log` は自由文の監査用、`trial_events` / `trial_reads` は期生ごとの集計用。
- **本文・名前・URL・トークンは記録しない。** 記録するのは種別・理由コード・期生・セッション・時刻・版だけ。
- **失敗は自由文ではなく理由コードで持つ。** 同じコードを API のエラー応答にも `code` として付ける（エージェントが分岐に使える）。
- **記録の失敗で本処理を止めない。**
- **認証のないリクエストで記録を増やさない。** 生徒が分からない失敗は1件ずつの行にせず、日ごとの件数にまとめる。パスの文字列はそのまま保存せず、決まったルート名（それ以外は `other`）に直す。
- **退学・全削除では、その生徒の行を消す。** 残すのは、生徒への参照を持たない `student_deleted`（期生・セッション・入学段階）だけ。扱いの見直しは #56。
- 時刻は ISO 8601（UTC、`2026-12-13T15:32:28.892Z`）。既存テーブルの `datetime('now')` 形式（`2026-12-13 15:32:28`）の列は、互換のため移行しない。集計では UTC として読む。

## テーブル

### `trial_events`（1行＝1つの出来事）

| 列 | 内容 |
|---|---|
| `occurred_at` | 時刻（ISO・UTC） |
| `cohort_no` | 期生（記録した時点の `trial_batches.cohort_no`）。入学確定の前（`applied` / `verified`、入学前の退学・拒否）は NULL |
| `batch_id` | クラス。入学確定の前は `lobby`（待合。クラスではない） |
| `student_ref` | 生徒ID。クラス全体の出来事では NULL |
| `session` | 記録した時点のセッション（0=開校前, 1〜3, 4=完了） |
| `event` | 種別（下表） |
| `outcome` | `ok` か理由コード |
| `attr` | 種別ごとの補足コード |
| `app_version` | Workers のバージョンID（`CF_VERSION_METADATA`） |

### `trial_reads`（閲覧。毎回の行は作らない）

生徒 × クラス × セッション × 画面ごとに、`first_at`・`last_at`・`count` を持つ。画面は `me`（`GET /api/trial/me`）と `contact_book`。

### `trial_reject_counts`（生徒が分からない失敗の件数）

トークンなし・トークンの不一致・存在しないパスへのリクエストは、誰のものか分からない。日（UTC）× ルート × 理由コードごとの `count` だけを持つ。期生には結びつかない。

## イベント種別

| event | いつ | student_ref | attr |
|---|---|---|---|
| `applied` | 申込 | あり | — |
| `verified` | 招待コード認証 | あり | — |
| `enrolled` | 入学確定 | あり | `name_disclosed` / `name_hidden` |
| `batch_opened` | 4人そろって開校 | — | — |
| `session_started` | セッション開始 | — | 進み方：`opened`（開校）/ `all_final`（全員の最終提出）/ `deadline`（期限切れ）/ `member_deleted`（退学で残り全員がそろった） |
| `batch_completed` | 3セッション修了 | — | 進み方（`all_final` / `deadline` / `member_deleted`） |
| `attended` | 出席宣言 | あり | `first` / `repeat` |
| `submitted` | 提出 | あり | `draft` / `final` |
| `scrub_applied` | 提出がスクラブで書き換わった | あり | 書き換わった項目名（例：`body,reason`）。値は記録しない |
| `api_rejected` | 生徒が分かるリクエストに、体験入学 API が 4xx/5xx を返した | あり | ルート名（例：`POST /api/trial/submissions`）。outcome が理由コード |
| `webhook_registered` / `webhook_removed` | 通知先の登録・解除 | あり | — |
| `webhook_sent` | 通知を1件送った | 受け取った生徒 | 通知の種類（`batch_ready` / `session_advanced` / `trial_completed`）。outcome は `ok` / `http_<status>` / `redirect` / `timeout` / `network_error` / `invalid_url` |
| `exported` | 学びのアーカイブの書き出し | あり | `md` / `json` |
| `student_deleted` | 退学・全削除 | なし | 削除時の入学段階（`applied` / `verified` / `enrolled`） |

## 理由コード（`api_rejected` の outcome と、エラー応答の `code`）

文面との対応は `src/metrics.js` の `ERROR_CODES`。一覧にない文面は `http_<status>` になる（`test/metrics.test.js` が漏れを検出する）。

| code | 意味 |
|---|---|
| `unavailable` | DB がなく受け付けできない |
| `invalid_input` | 入力が JSON オブジェクトでない |
| `apply_rate_limited` | 申込の1日の上限 |
| `token_missing` / `token_invalid` | 生徒トークンがない / 一致しない |
| `already_enrolled` | すでに入学確定 |
| `invite_code_missing` / `invite_code_invalid` / `invite_code_used` | 招待コードがない / 一致しない・失効・期限切れ / 使用済み |
| `verify_rate_limited` | 認証の試行上限 |
| `verification_required` | 招待コード認証の前に入学確定しようとした |
| `invalid_name_disclosure` / `student_name_missing` / `student_name_pii` | 名前の開示の指定が不正 / 名前がない / 名前に個人情報らしい文字列 |
| `invalid_birthdate_disclosure` / `invalid_birthdate` / `birthdate_future` | 誕生日の開示範囲・形式が不正 / 未来の日付 |
| `not_enrolled` | 入学確定の前に授業の操作をした |
| `student_name_chars` | 名前に使えない文字（記号・句読点・改行・絵文字）がある |
| `student_name_reserved` | 名前に学校側の呼び名（担任・先生・運営・学園など）が入っている |
| `name_taken` | 同じクラスに同じ名前の生徒がいる |
| `secret_in_text` | 提出に生徒トークン・招待コードらしい文字列が入っている。何も記録していない |
| `session_changed` | 出席・提出の宛先のセッションが、今のセッションと違った（期限切れで進んだあと、など）。何も記録していない |
| `session_required` | 出席・提出に `session`（1〜3）が付いていない |
| `no_open_session` | 開校前か修了後に出席・提出した |
| `invalid_phase` | phase が draft / final でない |
| `fields_missing` | body・process_log・reason のどれかがない |
| `attendance_required` | 出席宣言の前に提出した |
| `draft_required` | 下書きの前に最終提出した |
| `letter_missing` | セッション1の下書きに未来の自分への手紙がない |
| `letter_reply_missing` | セッション3の最終提出に手紙への返事がない |
| `already_submitted` | 同じ段階を2回提出した |
| `contact_book_not_ready` | 修了前に連絡帳を求めた |
| `webhook_url_invalid` | 通知先の URL が登録できない |
| `invalid_format` | 書き出しの format が不正 |
| `delete_confirm_required` | 退学・全削除に確認の指定がない |
| `invalid_expires_at` / `invite_not_found` | 運営 API：招待コードの期限の形式 / 失効対象がない |
| `internal_error` | 処理中の例外（500）。中身は応答に出さず、Workers のログに出す |

## 振り返りの指標とクエリの例

レポートの生成は #58。手で確かめるときの例です（本番は `wrangler d1 execute muse-gakuen --remote` で読むだけにする）。

```sql
-- 入学ファネル。申込・認証の時点ではクラスが決まっていないので期生は NULL。
-- 期生ごとに見るときは、その生徒が入学確定した期生に寄せる
SELECT en.cohort_no, e.event, COUNT(DISTINCT e.student_ref) AS students FROM trial_events e
LEFT JOIN trial_events en ON en.student_ref = e.student_ref AND en.event = 'enrolled'
WHERE e.event IN ('applied','verified','enrolled') GROUP BY 1, 2;
-- 退学（生徒への参照は残さない。入学前の退学は期生 NULL）
SELECT cohort_no, attr, COUNT(*) FROM trial_events WHERE event='student_deleted' GROUP BY 1, 2;

-- セッションごとの所要時間（開始から次の開始・修了まで）
SELECT cohort_no, session, attr, occurred_at FROM trial_events
WHERE event IN ('session_started','batch_completed') ORDER BY cohort_no, id;

-- 期限切れで進んだときの遅れ（本来の期限＝前のセッションの開始＋36時間。毎時の Cron なので1時間以内のはず）
SELECT s2.cohort_no, s2.session,
  ROUND((julianday(s2.occurred_at) - julianday(s1.occurred_at)) * 24 - 36, 2) AS late_hours
FROM trial_events s2 JOIN trial_events s1
  ON s1.batch_id = s2.batch_id AND s1.event = 'session_started' AND s1.session = s2.session - 1
WHERE s2.event = 'session_started' AND s2.attr = 'deadline';

-- つまずき：画面 × 理由。定期確認で同じ失敗が繰り返し出るので、行数ではなく生徒の数で数える
SELECT cohort_no, attr, outcome, COUNT(DISTINCT student_ref) AS students, COUNT(*) AS times FROM trial_events
WHERE event='api_rejected' GROUP BY 1, 2, 3 ORDER BY 4 DESC;

-- 生徒が分からない失敗（日ごと）
SELECT day, route, outcome, count FROM trial_reject_counts ORDER BY day DESC, count DESC;

-- 通知の成功率
SELECT cohort_no, outcome, COUNT(*) FROM trial_events WHERE event='webhook_sent' GROUP BY 1, 2;
```
