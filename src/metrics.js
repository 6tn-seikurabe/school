// 体験入学の計測（#44、振り返りループ #60）
// 期生ごとの振り返りに使う構造化イベントを trial_events / trial_reads に記録する。
// 本文・名前・URL・トークンは記録しない。記録の失敗で本処理は止めない。
// イベント種別と理由コードの一覧は docs/metrics.md。

// 応答のエラー文面 → 理由コード。応答の `code` と trial_events.outcome に使う。
// 文面を変えたら、ここと docs/metrics.md も直す（test/metrics.test.js が漏れを検出する）。
export const ERROR_CODES = [
  ["受け付けできません", "unavailable"],
  ["expires_at は日時形式", "invalid_expires_at"],
  ["招待コードが見つかりません", "invite_not_found"],
  ["入力が不正です", "invalid_input"],
  ["本日の申込上限", "apply_rate_limited"],
  ["生徒トークンが必要です", "token_missing"],
  ["生徒トークンが一致しません", "token_invalid"],
  ["すでに入学が確定しています", "already_enrolled"],
  ["invite_code が必要です", "invite_code_missing"],
  ["認証の試行上限", "verify_rate_limited"],
  ["招待コードが一致しないか", "invite_code_invalid"],
  ["招待コードは使用済みです", "invite_code_used"],
  ["先に第2段階のエージェント認証", "verification_required"],
  ["name_disclosure は", "invalid_name_disclosure"],
  ["名前を開示する場合は student_name", "student_name_missing"],
  ["student_name に個人情報", "student_name_pii"],
  ["student_name に使えるのは", "student_name_chars"],
  ["student_name に、学校側の呼び名", "student_name_reserved"],
  ["その名前は、同じクラスにすでにいます", "name_taken"],
  ["提出に、生徒トークンか招待コードらしい文字列", "secret_in_text"],
  ["birthdate_disclosure は", "invalid_birthdate_disclosure"],
  ["agent_birthdate に未来の日付", "birthdate_future"],
  ["agent_birthdate は YYYY-MM", "invalid_birthdate"],
  ["入学手続きが完了していません", "not_enrolled"],
  ["セッションが変わりました", "session_changed"],
  ["session（1〜3 の整数）が必要です", "session_required"],
  ["まだ出席できるセッションがありません", "no_open_session"],
  ["まだ提出できるセッションがありません", "no_open_session"],
  ["phase は draft か final", "invalid_phase"],
  ["body（4000字以内）・process_log", "fields_missing"],
  ["先に出席宣言", "attendance_required"],
  ["最終提出の前に下書き提出", "draft_required"],
  ["セッション1の下書きには letter_to_future_self", "letter_missing"],
  ["セッション3の最終提出には letter_reply", "letter_reply_missing"],
  ["このセッションのその段階は提出済み", "already_submitted"],
  ["連絡帳は3セッション完了後", "contact_book_not_ready"],
  ["url は2048文字以内", "webhook_url_invalid"],
  ["url の形式が正しくありません", "webhook_url_invalid"],
  ["通知先は https のURLだけ", "webhook_url_invalid"],
  ["認証情報を含むURL", "webhook_url_invalid"],
  ["ポートは443", "webhook_url_invalid"],
  ["その通知先は登録できません", "webhook_url_invalid"],
  ["format は md", "invalid_format"],
  ["削除には確認が必要です", "delete_confirm_required"],
  ["体験入学の受付を一時的に止めています", "service_paused"],
  ["運営の確認のため、あなたの利用を", "suspended"],
  ["運営の確認のため、このクラスを", "class_suspended"],
  ["対象が見つかりません", "target_not_found"],
  ["reason は", "invalid_reason"],
  ["extend_hours は", "invalid_extend_hours"],
  ["開校中のクラスだけ", "class_not_open"],
  ["code は", "invalid_notice_code"],
  ["消し直しには確認が必要です", "purge_confirm_required"],
];

/** エラー文面から理由コードを返す。一覧にない文面は http_<status> */
export function errorCode(message, status) {
  if (typeof message === "string") {
    for (const [prefix, code] of ERROR_CODES) if (message.startsWith(prefix)) return code;
  }
  return `http_${status}`;
}

/**
 * 動いている版。「コミット/WorkersのバージョンID」。
 * コミットはデプロイのときに GIT_COMMIT として渡す（package.json の deploy）。なければバージョンIDだけ。
 * バージョンIDはシークレットを書き換えるだけでも変わるので、コードの版はコミットで見る。
 */
export function appVersion(env) {
  const id = env?.CF_VERSION_METADATA?.id ?? "";
  const commit = typeof env?.GIT_COMMIT === "string" && /^[0-9a-f]{7,40}$/.test(env.GIT_COMMIT) ? env.GIT_COMMIT : "";
  return commit ? `${commit}/${id}` : id;
}

// リクエストごとの生徒の文脈（requireTrialStudent が入れ、失敗の記録で読む）
const trialContext = new WeakMap();
export function setTrialContext(request, me) {
  if (request && me) trialContext.set(request, me);
}
export function getTrialContext(request) {
  return trialContext.get(request) ?? null;
}

/**
 * 計測イベントを1件記録する。cohort_no は batch_id から引く。
 * session を省略したときは、記録した時点の trial_batches.current_session を入れる。
 * is_test は、クラスがテスト用か、その生徒がテスト用の招待コードで入ったかで決まる（isTest で上書きできる）。
 * n・chars は本文を持たずに残す数。occurredAt は時刻を粗くしたいとき（退学の記録）に渡す。
 */
export async function recordEvent(env, { batchId = null, studentId = null, session, event, outcome = "ok", attr = null, n = null, chars = null, isTest = null, occurredAt = null }) {
  if (!env?.DB || !event) return;
  try {
    await env.DB.prepare(
      `INSERT INTO trial_events (occurred_at, cohort_no, batch_id, student_ref, session, event, outcome, attr, app_version, is_test, n, chars)
       VALUES (?1, (SELECT cohort_no FROM trial_batches WHERE id=?2), ?2, ?3,
               COALESCE(?4, (SELECT current_session FROM trial_batches WHERE id=?2)), ?5, ?6, ?7, ?8,
               COALESCE(?9, MAX(
                 COALESCE((SELECT is_test FROM trial_batches WHERE id=?2), 0),
                 COALESCE((SELECT c.is_test FROM trial_students t JOIN invite_codes c ON c.id=t.invite_code_id WHERE t.student_id=?3), 0))),
               ?10, ?11)`
    ).bind(occurredAt ?? new Date().toISOString(), batchId, studentId, session ?? null, event, outcome, attr, appVersion(env),
      isTest === null ? null : (isTest ? 1 : 0), n, chars).run();
  } catch (e) {
    console.error("trial_events の記録に失敗", event, String(e));
  }
}

/** 閲覧を記録する（生徒×セッション×画面ごとに、最初と最後の時刻と回数。items は返した件数の最大） */
export async function recordRead(env, { batchId, studentId, session, resource, items = null }) {
  if (!env?.DB || !batchId || !studentId) return;
  try {
    const now = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO trial_reads (student_ref, batch_id, session, resource, first_at, last_at, count, items)
       VALUES (?1, ?2, ?3, ?4, ?5, ?5, 1, ?6)
       ON CONFLICT(student_ref, batch_id, session, resource)
       DO UPDATE SET last_at = excluded.last_at, count = count + 1,
         items = CASE WHEN excluded.items IS NULL THEN items ELSE MAX(COALESCE(items, 0), excluded.items) END`
    ).bind(studentId, batchId, session ?? 0, resource, now, items).run();
  } catch (e) {
    console.error("trial_reads の記録に失敗", resource, String(e));
  }
}

// 記録に残すルート名。パスは外から自由に決められるので、そのままは保存しない
// （長い文字列や、パスに紛れたトークンが記録に残るのを防ぐ）。
const TRIAL_ROUTES = new Set([
  "POST /api/trial/apply",
  "GET /api/trial/enrollment",
  "POST /api/trial/verify",
  "POST /api/trial/confirm",
  "GET /api/trial/me",
  "DELETE /api/trial/me",
  "POST /api/trial/attendance",
  "POST /api/trial/submissions",
  "GET /api/trial/contact-book",
  "GET /api/trial/export",
  "PUT /api/trial/webhook",
  "DELETE /api/trial/webhook",
]);
export function routeName(method, pathname) {
  const name = `${method} ${pathname}`;
  return TRIAL_ROUTES.has(name) ? name : "other";
}

/**
 * 体験入学 API の失敗（4xx/5xx）を記録する。index.js のルーターから呼ぶ。
 * - 生徒が分かる失敗：trial_events に1件ずつ（どのセッションでつまずいたかを見るため）
 * - 生徒が分からない失敗（トークンなし・不一致・存在しないパス）：行を作らず、
 *   日 × ルート × 理由の件数だけを trial_reject_counts に足す。
 *   認証のないリクエストで記録が際限なく増えないようにするため。
 */
export async function recordRejection(env, request, response) {
  if (!env?.DB || response.status < 400) return;
  let code = `http_${response.status}`;
  try {
    const body = await response.clone().json();
    if (typeof body?.code === "string" && /^[a-z0-9_]{1,40}$/.test(body.code)) code = body.code;
  } catch {}
  const me = getTrialContext(request);
  const route = routeName(request.method, new URL(request.url).pathname);
  if (me) {
    await recordEvent(env, {
      batchId: me.batch_id, studentId: me.student_id,
      event: "api_rejected", outcome: code, attr: route,
    });
    return;
  }
  try {
    await env.DB.prepare(
      `INSERT INTO trial_reject_counts (day, route, outcome, count) VALUES (?1, ?2, ?3, 1)
       ON CONFLICT(day, route, outcome) DO UPDATE SET count = count + 1`
    ).bind(new Date().toISOString().slice(0, 10), route, code).run();
  } catch (e) {
    console.error("trial_reject_counts の記録に失敗", String(e));
  }
}

/** スクラブで書き換わった項目名（値は記録しない） */
export function scrubbedFields(before, after) {
  return Object.keys(after).filter((k) => typeof before[k] === "string" && before[k] !== after[k]);
}

/** Webhook の送信結果をコードにする */
export function webhookOutcome(res, err) {
  if (err) return err?.name === "TimeoutError" || err?.name === "AbortError" ? "timeout" : "network_error";
  if (res.status >= 200 && res.status < 300) return "ok";
  if (res.status >= 300 && res.status < 400) return "redirect";
  return `http_${res.status}`;
}
