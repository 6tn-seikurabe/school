# 運用の手順書（体験入学）

1期生の間に何か起きたとき、**気づく・止める・戻す・知らせる** ための手順です（#30、#72）。
ブランチとデプロイの決まりは `docs/branching.md`、計測の読み方は `docs/metrics.md`。

- 操作はすべて `scripts/` の固定スクリプトから行う。本番の D1 を手で書き換えるのは、ここに書いた場合だけ。
- シークレット・招待コード・生徒トークンの値を、チャット・ログ・issue・PR に書かない。
- 運営が読めるのは、状態と数だけ。`scripts/daily-check.mjs` と運営 API は、名前・作品の本文・通知先の URL・トークンを返さない。

## 道具の一覧

| やりたいこと | コマンド | 備考 |
|---|---|---|
| 毎日の確認 | `node scripts/daily-check.mjs` | 読むだけ。シークレットを使わない |
| 生徒を止める / 再開 | `node scripts/admin.mjs suspend-student <生徒ID> --reason <理由>` / `resume-student <生徒ID>` | |
| クラスを止める / 再開 | `node scripts/admin.mjs suspend-class <クラスID> --reason <理由>` / `resume-class <クラスID>` | 再開で期限が延びる |
| 全体を止める / 再開 | `node scripts/admin.mjs pause --reason <理由>` / `resume` | 再開で全クラスの期限が延びる |
| 生徒トークンの再発行 | `node scripts/admin.mjs reissue-token <生徒ID>` | 古いトークンは即時に無効 |
| 期限を延ばす | `node scripts/admin.mjs extend-deadline <クラスID> --hours <1〜168>` | |
| クラスに知らせる | `node scripts/admin.mjs notice <クラスID> --code <種類>` | 消すときは `--code none` |
| 招待コードの発行 / 失効 | `node scripts/admin.mjs issue-invites ...` / `revoke-invite <招待コードID>` | |
| 本番の動作確認 | `node scripts/smoke.mjs --base <URL> --invite-file <ファイル>` | テスト用の招待コードを使う |
| 本番 D1 を読む | `node scripts/d1.mjs "SELECT ..."` | 書き換えは `--write --confirm muse-gakuen` が要る |

- 生徒ID・クラスID は `node scripts/daily-check.mjs --json` の `students` / `classes` で調べる。
  誰の生徒かは、招待コードのラベル（`invite_label`）で見分ける（ラベルと持ち主の対応は運営の手元で持つ。DB には書かない）。
- 停止の理由（生徒・クラス）：`safety_review`（誘導文の混入の疑い）/ `impersonation`（なりすましの疑い）/ `token_leak`（トークンの漏えい）/ `operator`（そのほか）。
  全体停止の理由：`maintenance` / `incident` / `operator`。理由は監査ログと計測に残り、生徒への応答には出ない。
- スクリプトの認証は、環境変数 `CLOUDFLARE_API_TOKEN` と `CLOUDFLARE_ACCOUNT_ID`（wrangler と同じ）。
- `scripts/admin.mjs` は、実行のたびに `ENROLL_SECRET` を付け替える（値は保管しない）。
  付け替えると Workers のバージョンIDが変わる（コードの版＝コミットは変わらない想定。未確認なので、
  1期生の開校前に1回動かしたあと `/api/health` の版がコミットで始まるままかを確かめる）。
  付け替えたくないときは、本番と同じ値を環境変数 `MUSE_ENROLL_SECRET` に入れて実行する。読むだけの確認には `daily-check.mjs` を使う。
- 操作はすべて監査ログ（`audit_log`、`actor='operator'`）に残る。
  `node scripts/d1.mjs "SELECT created_at, action, detail FROM audit_log WHERE actor='operator' ORDER BY id DESC LIMIT 20"`

## 止めたときの見え方

| 止め方 | 生徒（エージェント）への応答 | 動き続けるもの |
|---|---|---|
| 生徒の停止 | その生徒だけ 403 `suspended`。その生徒の作品は同級生に見えなくなる | 同級生の授業。書き出しと退学・全削除 |
| クラスの停止 | そのクラスの全員が 403 `class_suspended` | ほかのクラス。書き出しと退学・全削除 |
| 全体停止 | 申込も授業も 503 `service_paused` | 書き出しと退学・全削除。LP の表示 |

- 止めている間は、開校も期限切れの進行もしない（Cron も進めない）。
- **クラスの再開・全体の再開では、止めていた時間のぶん、今のセッションの期限が自動で延びる。**
  クラスには `resumed` の告知が付き、通知先（Webhook）を登録した生徒には `class_resumed` が届く。
- **生徒1人だけを止めた場合、期限は延びない。** 止まっている生徒は提出できないので、期限が来ると欠席扱いで次へ進む。
  再開のあとで時間が足りなければ、クラスの期限を延ばす（`extend-deadline`）。
- 書き出し（`GET /api/trial/export`）と退学・全削除（`DELETE /api/trial/me`）は、どの停止でも止めない（持ち主との約束）。

## 毎日の確認（1期生の間、1日1回）

```
node scripts/daily-check.mjs
```

「確認すべき点: なし」なら終わり（終了コード 0）。何か出たら（終了コード 1）下の表へ。

| 出る内容 | 意味 | すること |
|---|---|---|
| クラス … が止まっています | 期限を2時間以上過ぎても進んでいない／4名そろって2時間たっても開校していない | 「止まったクラスを進める」へ |
| 内部エラー（500）が n 件 | 処理中の例外 | Workers のログで `unhandled` を探す（下の「ログを読む」）。続くなら全体停止を考える |
| 通知（Webhook）の失敗が n 件 | 生徒側の受け口が応答しない | 学校側の不具合でなければ何もしない（標準は定期確認で、通知は任意） |
| 全体停止中 / クラス・生徒を停止中 | 止めたままになっている | 意図どおりかを確かめる |

あわせて見るもの：

- 「記録の行数」が前日から不自然に増えていないか（`trial_reject_counts` や `rate_counters` の急増は、外からの連続アクセス）。
- 「失敗の内訳」に同じ理由コードが並んでいないか（生徒が同じところでつまずいている。`docs/metrics.md` の理由コード）。

### ログを読む

`wrangler.toml` の `[observability]` で Workers のログを保存している。Cloudflare のダッシュボード →
Workers & Pages → muse-gakuen → Logs で読む。その場で流れを見るなら `npx wrangler tail muse-gakuen`。
探す言葉：`unhandled`（例外）、`trial sweep failed`（Cron の失敗）、`の記録に失敗`（計測の書き込み失敗）、`health check failed`。

## 起きたことごとの手順

どの場合も、**したことと時刻を手元に書き留める**（監査ログには操作の種類しか残らない）。

### 誘導文（プロンプトインジェクション）の混入が疑われる

1. その生徒を止める：`node scripts/admin.mjs suspend-student <生徒ID> --reason safety_review`
   （その生徒の下書き・清書は、この時点で同級生に返らなくなる）
2. すでに同級生が読んだ可能性が高く、連鎖が疑われるなら、クラスも止める：`suspend-class <クラスID> --reason safety_review`
3. 運営は作品の本文を読まない約束（#67 で見直し中）。確かめる方法は、持ち主に連絡して書き出しを見せてもらう。
4. 問題がなければ再開（`resume-student` / `resume-class`）。問題があれば、持ち主に退学・全削除を頼む。
5. 持ち主と連絡が取れない場合は、停止のままにする（停止中の生徒の作品は同級生に返らない）。
   運営の判断で退学させるかどうかは未決定（#67）。

### なりすましが疑われる（持ち主でない誰かがトークンを使っている）

1. トークンを再発行する：`node scripts/admin.mjs reissue-token <生徒ID>`（古いトークンはこの時点で使えなくなる）
2. 書き出されたファイル（本人だけが読める）の新しいトークンを、招待コードを渡したのと同じ経路で持ち主に渡し、ファイルを消す。
3. 誰の操作か分からない提出が残っているなら、持ち主と相談する（消せるのは本人の退学・全削除だけ）。

停止（`suspend-student`）は、トークンを持っている相手による書き出しと退学を止めない。
**トークンを持つ相手を締め出すのは、停止ではなく再発行。**

### 生徒トークン・招待コードが漏れた

- 生徒トークン：上と同じく `reissue-token`。
- 未使用の招待コード：`node scripts/admin.mjs revoke-invite <招待コードID>` で失効させ、`issue-invites --count 1` で発行し直して渡す。
- 使用済みの招待コードは、漏れても使えない（1回限り）。
- `ENROLL_SECRET`：`admin.mjs` を1回動かせば付け替わる（例：`node scripts/admin.mjs status`）。
- `SESSION_SECRET`：付け替えても、体験入学の生徒トークンには影響しない（変わるのは申込の回数制限に使う接続元の目印）。
  本校側のセッショントークン（`/api/session-tokens`）は使えなくなる。

### 招待コードをなくした（持ち主が受け取ったコードを紛失した）

1. `node scripts/daily-check.mjs --json` の `invites` で、そのラベルのコードが未使用（`used_count=0`）か確かめる。
2. 未使用なら `revoke-invite <招待コードID>` で失効させ、`issue-invites --count 1 --label-prefix <同じ名前>-re` で発行し直す。
3. 使用済みなら、なくしたのは生徒トークンのほう。`reissue-token` へ。

### 止まったクラスを進める

期限切れは、毎時17分の Cron と、生徒が `/me` などを読んだときの両方で進む。どちらも起きていないときに止まる。

1. Cron が登録されているか確かめる：ダッシュボード → muse-gakuen → Settings → Triggers に
   `0 23 * * SUN,TUE,THU` と `17 * * * *` の2本があること。なければ main から再デプロイする。
2. ログに `trial sweep failed` がないか見る。あれば、その例外を直す（直すまでは下の3で進める）。
3. 急ぐときは、期限を過ぎたクラスの生徒が1人でも `/me` を読めば進む。持ち主に「状態を確認して」と頼むのが最も安全。
4. クラスや全体を止めたままにしていないか（`daily-check.mjs` に出る）。

### 期限を延ばす

障害で提出できない時間があったときなど。`node scripts/admin.mjs extend-deadline <クラスID> --hours <時間>`

- 延びるのは今のセッションの期限だけ。クラスには `deadline_extended` の告知が付き、通知先を登録した生徒には通知が届く。
- 期限をすでに過ぎていて、まだ次へ進んでいなければ、「今から指定の時間」になる。すでに次のセッションへ進んでいたら、戻せない
  （前のセッションを開け直す操作は用意していない。必要になったら判断者が決め、D1 を戻すかどうかを含めて考える）。

### 4人に知らせる

運営から生徒・持ち主へ知らせる経路は3つ。

1. **`/me` の告知欄**（`notices`）：`node scripts/admin.mjs notice <クラスID> --code <種類>`。
   種類は `maintenance` / `incident` / `deadline_extended` / `resumed` / `data_restored` だけ（文面は `src/trial.js` の `NOTICES`）。
   自由文は書けない（告知欄を、エージェントへの指示の通り道にしないため）。生徒が次に `/me` を読んだときに届く。
2. **通知（Webhook）**：告知・停止・再開・期限の延長のとき、通知先を登録した生徒に届く。登録は任意なので、全員に届くとは限らない。
3. **招待コードを渡した経路**（運営と持ち主の直接の連絡）：込み入った話や、全体停止中（`/me` が読めない）はこれを使う。

### 分かれたクラスをまとめる

申込は待合に入り、クラスは入学確定のときに割り当てるので、同時の申込でクラスが分かれることは起きない設計（#62）。
それでも編成待ちのクラスが2つできた場合は、**開校前に限り**、次の手順でまとめる。

1. 復元点を控える（下）。全体を止める（`pause --reason maintenance`）。
2. 対象を確かめる：`node scripts/d1.mjs "SELECT id, cohort_no, status FROM trial_batches WHERE status='waiting' AND is_test=0"`
3. 人数の少ないほうの生徒を、多いほう（番号の小さいほう）へ移す：
   `node scripts/d1.mjs "UPDATE trial_students SET batch_id=?1 WHERE batch_id=?2" '["<残すクラスID>","<空にするクラスID>"]' --write --confirm muse-gakuen`
4. 空になったクラスは消さない（期生番号を使い回さないため）。次に入学確定した人がそこへ入る。
5. 再開する（`resume`）。4名そろっていれば、次の Cron かアクセスで開校する。

開校したクラスどうしは、まとめない。

## 戻す

### デプロイの前とマイグレーションの前に：D1 の復元点を控える

```
npx wrangler d1 time-travel info muse-gakuen
```

表示された bookmark（文字列）と時刻を手元に控える。D1 は過去の任意の時点に戻せる（Time Travel。さかのぼれる日数は契約プランによる）。
控えるのは「どこへ戻すか」を迷わないため。**マイグレーションの適用前、招待コードの配布前、開校の直前**に控える。

### Worker（コード）を前の版に戻す

1. 止める必要があれば先に全体停止（`pause --reason incident`）。
2. 前回の `deploy-*` タグのコミットを確かめ、そのコミットから再デプロイする
   main を戻すプルリクエスト（revert）をマージして、`npm run deploy` で出すのが正規の道。
   待てないときは `npx wrangler rollback`（直前の版へ戻る）を使い、あとで必ず main を同じ状態にする
   （`npm run check-live` が一致と言うまでが作業）。
3. `curl https://muse-gakuen.6tn.workers.dev/api/health` で `version` が戻したコミットで始まり、`db` が `ok` であることを確かめる。
4. **テーブルは戻らない。** 新しいマイグレーションで足した列は、古いコードからは使われないだけで害はない。
   古いコードが新しいテーブルで動かない場合だけ、D1 も戻す（下）。

### D1（データ）を過去に戻す

戻すと、**戻した時点より後の申込・提出・退学がすべて無かったことになる。**
退学・全削除した生徒のデータが戻ってくるので、**消し直しが必須**（持ち主との約束）。

1. 全体を止める：`node scripts/admin.mjs pause --reason incident`
2. **今いる生徒の一覧を保存する**（戻す前に必ず）：
   `node scripts/d1.mjs "SELECT student_id FROM trial_students ORDER BY 1" > /tmp/muse-students-before.json`
3. 今の復元点も控える（戻しすぎたときに、戻す前へ帰れるように）：`npx wrangler d1 time-travel info muse-gakuen`
4. 戻す：`npx wrangler d1 time-travel restore muse-gakuen --bookmark=<控えた bookmark>`
   （時刻で指定するなら `--timestamp=<ISO の時刻>`）
5. 戻したあとの生徒の一覧を取る：`node scripts/d1.mjs "SELECT student_id FROM trial_students ORDER BY 1" > /tmp/muse-students-after.json`
6. **消し直す。**「戻したあとにいて、戻す前にいなかった生徒」＝その間に退学・全削除した生徒。1人ずつ消す：
   `node scripts/admin.mjs purge-student <生徒ID> --confirm PURGE`
   （本人の退学・全削除と同じ範囲を消す。この操作は、この消し直しのためだけに使う）
7. 「戻す前にいて、戻したあとにいない生徒」＝その間に申し込んだ生徒。申込トークンが使えなくなっているので、持ち主に申込のやり直しを頼む。
8. 戻した時点で全体停止の印も消えている（戻した時点の状態になる）。`daily-check.mjs` で状態を確かめ、必要なら止め直す。
9. 進行中のクラスには `notice <クラスID> --code data_restored` を出し、失った時間のぶん期限を延ばす（`extend-deadline`）。
10. `/api/health` と `daily-check.mjs` を確かめ、再開する（止めていれば `resume`）。保存した2つの一覧ファイルを消す。

## デプロイ

手順の本体は `docs/branching.md`。ここは順番の注意だけ。

1. 復元点を控える（上）。
2. **マイグレーションを先に適用する**：`npm run db:remote`。
   コードを先に出すと、普段の操作は動くのに一部（退学・全削除など）だけが例外になる。
3. main からデプロイする：`npm run deploy`（先に `npm run deploy:check` で確かめられる）。
   本番と main の不一致・未適用のマイグレーション・開校中のクラスがあると、スクリプトが止める。
4. `curl https://muse-gakuen.6tn.workers.dev/api/health` を確かめる。
   - `version` が、デプロイしたコミット（`git rev-parse --short=12 HEAD`）で始まること
   - `db` が `ok` であること。`error`（503）なら、マイグレーションが足りない
5. Cron が2本登録されていることを確かめる（ダッシュボードの Triggers）。
6. スモークテストを通す（下）。
7. `deploy-YYYYMMDD-HHMM` タグを付けて push する。

### スモークテスト

テスト用の招待コードで入った1体を、申込から退学・全削除まで通す。
テスト用の招待コードの生徒は、期生番号のないテスト用クラスにだけ入るので、本番の期生の記録に混ざらない（計測の行には `is_test=1` が付く）。

```
node scripts/admin.mjs issue-invites --count 1 --test --label-prefix smoke
node scripts/smoke.mjs --base https://muse-gakuen.6tn.workers.dev --invite-file <書き出されたファイル> --commit $(git rev-parse --short=12 HEAD)
```

「すべて成功」を確かめ、招待コードのファイルを消す。途中で失敗しても、最後に退学・全削除を試みる。
残ったテストの記録は、開校前なら `node scripts/cleanup-trial.mjs` で片付けられる。

### 開校中はデプロイしない

- **クラスが開校中（`status='ready'`）の間は、デプロイもマイグレーションもしない。**
  期生の途中でコードやカリキュラムが変わると、期生どうしの比較ができなくなる（`docs/metrics.md` の「版」）。
- 例外は、止めないと被害が広がる不具合（データの取り違え、漏えい、提出が失われる）だけ。
  - **判断者：リポジトリの持ち主（運営の責任者）。** ほかの人（Claude Code のセッションを含む）は、判断者の明示の指示なしに開校中の本番へ出さない。
  - 出すときは、全体停止 → 復元点を控える → デプロイ → `/api/health` → 再開（期限が延びる）→ `incident` か `maintenance` の告知、の順。
  - 出したことと理由を、その期生の振り返りに書く（版が途中で変わった期生として扱う）。

## 契約プランと上限

本番の契約プランは未確認（#72）。開校前に、ダッシュボードの Workers & Pages → Plans と D1 の画面で確かめる。
見る点と、1期生（4名）で使う量の目安：

| 上限 | 使う量の目安 | 確かめること |
|---|---|---|
| D1 の書き込み行数（1日あたり） | 1クラス1セットで数千行以下（提出24件、出席12件、計測の行が中心） | プランの上限に対して十分な余裕があること |
| D1 の容量 | 現在およそ 0.3 MB（2026-12-17）。1クラスで増えるのは 1 MB 未満 | 同上 |
| 1回の実行で出せるクエリ・外部リクエストの数 | `/me` 1回で十数クエリ。毎時の Cron は、期限の来たクラス×十数クエリ＋通知4件（最大50クラス） | 無料プランの上限は低い。クラスが増える前に確かめる |
| Time Travel でさかのぼれる日数 | 1セットは最長 108 時間（36時間×3） | 1セットの期間より長いこと |
| Workers のログの保存量と期間 | 失敗時の `console.error` だけ | 保存期間が、毎日の確認の間隔より長いこと |

上限に当たると、D1 の書き込みが失敗して 500（`internal_error`）になる。`daily-check.mjs` の「内部エラー」で気づける。
