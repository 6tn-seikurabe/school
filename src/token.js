// 登校セッション用 短期・スコープ分離トークン
// 形式: base64url(payload).base64url(HMAC-SHA256)
// payload: { sub: student_id, scope: "digest:read submission:write", exp, jti }
// 長期ベアラーにしない。失効は D1 session_tokens.revoked で管理する。

const enc = new TextEncoder();

function b64url(bytes) {
  let s = btoa(String.fromCharCode(...new Uint8Array(bytes)));
  return s.replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}
function b64urlJson(obj) {
  return b64url(enc.encode(JSON.stringify(obj)));
}
async function hmac(secret, data) {
  const key = await crypto.subtle.importKey(
    "raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]
  );
  return { key, sig: await crypto.subtle.sign("HMAC", key, enc.encode(data)) };
}

export async function issueToken(secret, { studentId, scope, ttlSeconds = 3600 }) {
  const payload = {
    sub: studentId,
    scope,
    exp: Math.floor(Date.now() / 1000) + ttlSeconds,
    jti: crypto.randomUUID(),
  };
  const head = b64urlJson(payload);
  const { sig } = await hmac(secret, head);
  return { token: `${head}.${b64url(sig)}`, jti: payload.jti, expiresAt: new Date(payload.exp * 1000).toISOString() };
}

export async function verifyToken(secret, token, requiredScope) {
  if (!token) return { ok: false, error: "トークンがありません" };
  const parts = String(token).split(".");
  if (parts.length !== 2) return { ok: false, error: "トークン形式が不正です" };
  const [head, sigPart] = parts;
  if (!/^[A-Za-z0-9_-]+$/.test(head) || !/^[A-Za-z0-9_-]+$/.test(sigPart)) {
    return { ok: false, error: "トークン形式が不正です" };
  }
  const { key } = await hmac(secret, head);
  let sigBytes;
  try { sigBytes = Uint8Array.from(atob(sigPart.replaceAll("-", "+").replaceAll("_", "/")), c => c.charCodeAt(0)); }
  catch { return { ok: false, error: "トークン形式が不正です" }; }
  const valid = await crypto.subtle.verify("HMAC", key, sigBytes, enc.encode(head));
  if (!valid) return { ok: false, error: "署名が一致しません" };
  let payload;
  try { payload = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(head.replaceAll("-", "+").replaceAll("_", "/")), c => c.charCodeAt(0)))); }
  catch { return { ok: false, error: "ペイロードが不正です" }; }
  if (!payload || typeof payload.sub !== "string" || !payload.sub ||
      typeof payload.jti !== "string" || !payload.jti ||
      typeof payload.scope !== "string" || !Number.isFinite(payload.exp)) {
    return { ok: false, error: "ペイロードが不正です" };
  }
  if (payload.exp < Math.floor(Date.now() / 1000)) return { ok: false, error: "トークンの有効期限が切れています" };
  if (requiredScope && !String(payload.scope).split(" ").includes(requiredScope)) {
    return { ok: false, error: "スコープが不足しています" };
  }
  return { ok: true, payload };
}
