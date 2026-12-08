/**
 * Firebase ID token 驗證（不依賴 firebase-admin，只用 Node 內建 crypto）
 *
 * 前端用 Google 登入後，以 `Authorization: Bearer <idToken>` 呼叫 function。
 * 這裡驗證：Google 簽章、aud/iss 屬於本專案、未過期、email 已驗證且在白名單內。
 *
 * 需在 Netlify 環境變數設定：
 *   FIREBASE_PROJECT_ID  例：my-farm-12345（Firebase 設定裡的 projectId）
 *   ALLOWED_EMAILS       允許使用的 Google 帳號，多個用逗號分隔
 * 兩者任一未設定 → 一律拒絕（寧可功能停用，也不要對外開放）。
 */
'use strict';

const crypto = require('crypto');

const CERT_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';

let certCache = { certs: null, expiresAt: 0 };

async function getCerts() {
  if (certCache.certs && Date.now() < certCache.expiresAt) return certCache.certs;
  const res = await fetch(CERT_URL, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error('無法取得 Google 公鑰（' + res.status + '）');
  const m = (res.headers.get('cache-control') || '').match(/max-age=(\d+)/);
  certCache = {
    certs: await res.json(),
    expiresAt: Date.now() + (m ? Number(m[1]) : 3600) * 1000,
  };
  return certCache.certs;
}

const b64url = (s) => Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64');

async function verifyIdToken(token, projectId, opts = {}) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw new Error('token 格式錯誤');

  let header, payload;
  try {
    header = JSON.parse(b64url(parts[0]).toString('utf8'));
    payload = JSON.parse(b64url(parts[1]).toString('utf8'));
  } catch (_) {
    throw new Error('token 無法解析');
  }
  if (header.alg !== 'RS256') throw new Error('token 演算法不符');

  const certs = await (opts.getCerts || getCerts)();
  const cert = certs[header.kid];
  if (!cert) throw new Error('token 簽章金鑰不明');

  const valid = crypto
    .createVerify('RSA-SHA256')
    .update(parts[0] + '.' + parts[1])
    .verify(cert, b64url(parts[2]));
  if (!valid) throw new Error('token 簽章無效');

  const now = Math.floor((opts.now || Date.now()) / 1000);
  if (payload.aud !== projectId) throw new Error('token 不屬於此專案');
  if (payload.iss !== 'https://securetoken.google.com/' + projectId) throw new Error('token 發行者不符');
  if (!payload.exp || payload.exp < now) throw new Error('登入已過期，請重新整理頁面');
  if (!payload.iat || payload.iat > now + 300) throw new Error('token 時間異常');
  if (!payload.sub) throw new Error('token 缺少使用者');
  return payload;
}

/**
 * 檢查請求者是否為授權帳號。
 * 回傳 { ok:true, user } 或 { ok:false, status, error }。
 */
async function requireOwner(event, opts = {}) {
  const env = opts.env || process.env;
  const projectId = (env.FIREBASE_PROJECT_ID || '').trim();
  const allowed = (env.ALLOWED_EMAILS || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (!projectId || !allowed.length) {
    return { ok: false, status: 503, error: '伺服器尚未設定 FIREBASE_PROJECT_ID 與 ALLOWED_EMAILS，功能暫停使用' };
  }

  const headers = event.headers || {};
  const auth = headers.authorization || headers.Authorization || '';
  const m = auth.match(/^Bearer\s+(\S+)$/i);
  if (!m) return { ok: false, status: 401, error: '請先用 Google 帳號登入' };

  let p;
  try {
    p = await verifyIdToken(m[1], projectId, opts);
  } catch (e) {
    return { ok: false, status: 401, error: '登入驗證失敗：' + e.message };
  }
  const email = String(p.email || '').toLowerCase();
  if (!email || p.email_verified !== true || !allowed.includes(email)) {
    return { ok: false, status: 403, error: '此帳號沒有使用權限' };
  }
  return { ok: true, user: p };
}

module.exports = { verifyIdToken, requireOwner };
