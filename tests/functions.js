// netlify/functions 回歸測試：登入驗證、diagnose 送給 Claude 的請求格式（純 Node，不需安裝套件、不連網）
//
// 執行：node tests/functions.js
// GitHub 上每次 push／PR 會自動跑（.github/workflows/test.yml）。
//
// 用自己產生的 RSA 金鑰簽 token，把 Google 公鑰網址換成這把金鑰；
// 其他對外連線一律失敗，所以通過驗證後各函式會回「上游失敗」之類的錯誤，這是預期的。
'use strict';
const crypto = require('crypto');
const path = require('path');

const PROJECT = 'farm-test';
const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const PUB_PEM = publicKey.export({ type: 'spki', format: 'pem' });

let claudeReq = null;   // diagnose 呼叫 Claude 時記下請求，回一個「思考區塊在前、文字在後」的假回應
global.fetch = async (url, init) => {
  if (String(url).startsWith('https://www.googleapis.com/robot/v1/metadata/x509/')) {
    return new Response(JSON.stringify({ k1: PUB_PEM }), { headers: { 'cache-control': 'max-age=3600' } });
  }
  if (claudeReq && String(url) === 'https://api.anthropic.com/v1/messages') {
    claudeReq.headers = init.headers; claudeReq.body = JSON.parse(init.body);
    return new Response(JSON.stringify({ model: claudeReq.body.model, stop_reason: 'end_turn', usage: {},
      content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: '{"狀態":"正常"}' }] }));
  }
  throw new Error('test: network disabled');
};

const b64u = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
function token(over = {}) {
  const now = Math.floor(Date.now() / 1000);
  const payload = Object.assign({ aud: PROJECT, iss: 'https://securetoken.google.com/' + PROJECT, iat: now - 60, exp: now + 3600,
    sub: 'u1', email: 'me@example.com', email_verified: true }, over);
  const head = b64u({ alg: 'RS256', kid: 'k1' }) + '.' + b64u(payload);
  return head + '.' + crypto.createSign('RSA-SHA256').update(head).sign(privateKey).toString('base64url');
}

const req = (auth, method = 'POST') => ({ httpMethod: method, headers: auth ? { authorization: 'Bearer ' + auth } : {},
  body: JSON.stringify({ crop: '番茄', start: '2026-12-01', end: '2026-12-07', plots: [], crops: ['番茄'] }) });
const setEnv = (on) => {
  if (on) { process.env.FIREBASE_PROJECT_ID = PROJECT; process.env.ALLOWED_EMAILS = 'Me@Example.com, other@example.com'; }
  else { delete process.env.FIREBASE_PROJECT_ID; delete process.env.ALLOWED_EMAILS; }
};

let fail = 0;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fail++; };
const GATE = [401, 403, 503];

(async () => {
  delete process.env.ANTHROPIC_API_KEY;   // diagnose 通過驗證後停在「沒設 API key」，不會真的呼叫 Claude
  for (const name of ['amis', 'daily', 'diagnose']) {
    const { handler } = require(path.join(__dirname, '..', 'netlify', 'functions', name + '.js'));
    setEnv(false);
    let r = await handler(req(token()));
    ok(r.statusCode === 503, `${name}：沒設 FIREBASE_PROJECT_ID／ALLOWED_EMAILS → 503（${r.statusCode}）`);
    setEnv(true);
    r = await handler(req(null));
    ok(r.statusCode === 401, `${name}：沒帶 token → 401（${r.statusCode}）`);
    r = await handler(req(token({ exp: Math.floor(Date.now() / 1000) - 10 })));
    ok(r.statusCode === 401, `${name}：token 過期 → 401（${r.statusCode}）`);
    r = await handler(req(token({ aud: 'someone-else' })));
    ok(r.statusCode === 401, `${name}：別的 Firebase 專案的 token → 401（${r.statusCode}）`);
    r = await handler(req(token().replace(/\.[^.]+$/, '.' + Buffer.from('x').toString('base64url'))));
    ok(r.statusCode === 401, `${name}：簽章被竄改 → 401（${r.statusCode}）`);
    r = await handler(req(token({ email: 'stranger@example.com' })));
    ok(r.statusCode === 403, `${name}：不在 ALLOWED_EMAILS 名單 → 403（${r.statusCode}）`);
    r = await handler(req(token({ email_verified: false })));
    ok(r.statusCode === 403, `${name}：email 未驗證 → 403（${r.statusCode}）`);
    r = await handler(req(token()));
    ok(!GATE.includes(r.statusCode), `${name}：名單內帳號（大小寫不同）→ 通過驗證（${r.statusCode}）`);
    if (name === 'daily') {
      r = await handler(req(null, 'OPTIONS'));
      ok(r.statusCode === 200, `${name}：OPTIONS 預檢不需 token（${r.statusCode}）`);
    }
  }

  // diagnose：每個模型送出的請求都合法（MODEL 在載入時讀環境變數，所以每次重新載入）
  process.env.ANTHROPIC_API_KEY = 'test';
  const file = path.join(__dirname, '..', 'netlify', 'functions', 'diagnose.js');
  for (const model of ['', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5']) {
    if (model) process.env.DIAGNOSE_MODEL = model; else delete process.env.DIAGNOSE_MODEL;
    delete require.cache[require.resolve(file)];
    claudeReq = {};
    const r = await require(file).handler(req(token()));
    const b = claudeReq.body || {}, out = JSON.parse(r.body || '{}');
    const label = model || '預設 claude-opus-4-8';
    ok(r.statusCode === 200 && out.diagnosis && out.diagnosis.狀態 === '正常', `diagnose ${label}：略過思考區塊、讀到 JSON（${r.statusCode}）`);
    ok(b.max_tokens >= 8000, `diagnose ${label}：max_tokens 留空間給思考（${b.max_tokens}）`);
    if (model === 'claude-opus-5-5') {
      ok(!b.thinking && b.output_config && b.output_config.effort === 'low', 'diagnose claude-opus-5-5：不送 thinking（停用會 400），effort=low');
      ok(b.fallbacks === 'default' && /server-side-fallback/.test(claudeReq.headers['anthropic-beta'] || ''), 'diagnose claude-opus-5-5：被安全機制誤擋時自動改用備援模型');
    }
    if (!model) ok(!b.thinking && !b.output_config, 'diagnose 預設 claude-opus-4-8：不開思考（最短等待）');
  }
  claudeReq = null;

  console.log(fail ? 'FAILED ' + fail : 'ALL PASS');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
