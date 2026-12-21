#!/usr/bin/env node
/**
 * 管理员「验证码登录」回归守卫（邮箱 / 手机，免密码）。
 * 自包含：本套件自行拉起服务器（临时 DATA_DIR，mock 邮件 jsonTransport + mock 短信），跑完自动退出。
 *   node tests/verify-admin-login-code.js [port]
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.argv[2] || 19098);
const BASE = 'http://127.0.0.1:' + PORT;
process.env.POKER_API_KEY_DISABLED = '1';
process.env.POKER_CONFIG_AUTH_DISABLED = '1'; // 回归放开「功能开关门禁」，便于配置邮件/短信

let pass = 0, fail = 0;
const fails = [];
function ok(cond, msg, extra) {
  if (cond) { pass++; console.log('✓ ' + msg); }
  else { fail++; fails.push(msg + (extra !== undefined ? ' → ' + JSON.stringify(extra) : '')); console.log('✗ ' + msg + (extra !== undefined ? ' → ' + JSON.stringify(extra) : '')); }
}

function killPort(port) {
  let out = '';
  try { out = execSync('netstat -ano', { encoding: 'latin1' }); } catch (e) { return; }
  const pids = new Set();
  out.split(/\r?\n/).filter(l => l.includes(':' + port) && /LISTENING/i.test(l))
    .forEach(l => { const p = l.trim().split(/\s+/).pop(); if (/^\d+$/.test(p)) pids.add(p); });
  pids.forEach(pid => { try { execSync('taskkill /F /PID ' + pid, { stdio: 'ignore' }); } catch (e) { /* 已退出 */ } });
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitHttp(url, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { const r = await fetch(url); if (r.ok || r.status === 401) return true; } catch (e) { /* 未就绪 */ }
    await sleep(400);
  }
  return false;
}
function startServer(dataDir) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['server/sync-server.js'], {
      cwd: ROOT,
      env: { ...process.env, DATA_DIR: dataDir, PORT: String(PORT) },
      stdio: 'ignore',
    });
    waitHttp(BASE + '/api/admin/status', 25000).then(ok2 => resolve(ok2 ? child : null));
  });
}
async function api(method, p, opts) {
  opts = opts || {};
  const headers = { 'Content-Type': 'application/json' };
  if (opts.token) headers['x-admin-token'] = opts.token;
  const r = await fetch(BASE + p, { method, headers, body: opts.body ? JSON.stringify(opts.body) : undefined });
  let data = {};
  try { data = await r.json(); } catch (e) {}
  return { status: r.status, data };
}
const TEST_EMAIL = 'adminlogin@example.com';
const TEST_PHONE = '13800000001';

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-adminlogin-'));
  const srv = await startServer(dir);
  if (!srv) { console.log('!! 服务器启动失败'); process.exit(1); }
  try {
    // 1) 初始化超管（带手机号）
    const setup = await api('POST', '/api/admin/setup', { body: { username: 'admin1', password: 'secret1', phone: TEST_PHONE } });
    ok(setup.status === 200 && setup.data.token, '初始化超管（含手机号）', setup);
    const token = setup.data.token;

    // 2) 开启邮件测试模式（jsonTransport）+ 短信 mock，使 /api/config 的 emailReady/smsReady 为真
    const ec = await api('POST', '/api/admin/email-config', { token, body: { enabled: true, jsonTransport: true } });
    ok(ec.data && ec.data.ok, '开启邮件测试模式', ec);
    const sc = await api('POST', '/api/admin/sms-config', { token, body: { enabled: true, provider: 'mock', authEnabled: true, codeLen: 6, ttlSec: 600, resendSec: 60, p: {} } });
    ok(sc.data && sc.data.ok, '开启短信 mock 服务', sc);

    const cfg = await api('GET', '/api/config');
    ok(cfg.data && cfg.data.emailReady === true, '/api/config.emailReady = true', cfg.data);
    ok(cfg.data && cfg.data.smsReady === true, '/api/config.smsReady = true', cfg.data);

    // 3) 绑定管理员邮箱（admin-bind 收码 → peek → bind-email）
    await api('POST', '/api/email/send-code', { token, body: { purpose: 'admin-bind', email: TEST_EMAIL, adminUsername: 'admin1' } });
    const peekBind = await api('POST', '/api/email/peek-code', { token, body: { email: TEST_EMAIL } });
    const bind = await api('POST', '/api/admin/bind-email', { token, body: { username: 'admin1', email: TEST_EMAIL, code: peekBind.data && peekBind.data.code } });
    ok(bind.data && bind.data.ok, '绑定管理员邮箱（用于邮箱验证码登录）', bind);

    // 4) 邮箱验证码登录：send-code(admin-login, 免 token) → 错码拒 → 正码登录 → 用后即焚
    const sendE = await api('POST', '/api/email/send-code', { body: { email: TEST_EMAIL, purpose: 'admin-login' } });
    ok(sendE.status === 200, '邮箱验证码登录：发送 admin-login 验证码（免 token）', sendE);
    const peekE = await api('POST', '/api/email/peek-code', { body: { email: TEST_EMAIL } });
    const codeE = peekE.data && peekE.data.code;
    ok(!!codeE, '邮箱验证码可 peek（测试模式）', peekE);
    const wrongE = await api('POST', '/api/admin/login-code', { body: { via: 'email', account: TEST_EMAIL, code: '000000' } });
    ok(wrongE.status === 400, '错误邮箱验证码被拒（400）', wrongE);
    const loginE = await api('POST', '/api/admin/login-code', { body: { via: 'email', account: TEST_EMAIL, code: codeE } });
    ok(loginE.status === 200 && loginE.data.token, '邮箱验证码登录成功并返回 token', loginE);
    if (loginE.data.token) {
      const me = await api('GET', '/api/admin/verify', { token: loginE.data.token });
      ok(me.status === 200 && me.data.username === 'admin1', '验证码登录的 token 可正常鉴权', me);
    }
    const reuseE = await api('POST', '/api/admin/login-code', { body: { via: 'email', account: TEST_EMAIL, code: codeE } });
    ok(reuseE.status === 400, '邮箱验证码一次性（用后即焚，重复使用被拒）', reuseE);

    // 5) 手机验证码登录：send-code(admin-login, 免 token) → 错码拒 → 正码登录
    const sendP = await api('POST', '/api/phone/send-code', { body: { phone: TEST_PHONE, purpose: 'admin-login' } });
    ok(sendP.status === 200 && sendP.data.mock, '手机验证码登录：发送 admin-login 验证码（免 token，mock）', sendP);
    const peekP = await api('POST', '/api/phone/peek-code', { body: { phone: TEST_PHONE } });
    const codeP = peekP.data && peekP.data.code;
    ok(!!codeP, '手机验证码可 peek（mock 模式）', peekP);
    const wrongP = await api('POST', '/api/admin/login-code', { body: { via: 'phone', account: TEST_PHONE, code: '000000' } });
    ok(wrongP.status === 400, '错误手机验证码被拒（400）', wrongP);
    const loginP = await api('POST', '/api/admin/login-code', { body: { via: 'phone', account: TEST_PHONE, code: codeP } });
    ok(loginP.status === 200 && loginP.data.token, '手机验证码登录成功并返回 token', loginP);

    // 6) 安全负向：未绑定邮箱的管理员被拒
    const noBind = await api('POST', '/api/admin/login-code', { body: { via: 'email', account: 'nobody@example.com', code: '111111' } });
    ok(noBind.status === 400 && /未绑定/.test(noBind.data.error || ''), '未绑定邮箱的管理员被拒', noBind);

    // 7) 门禁：邮件未就绪时，邮箱通道的 admin-login 发码被拒
    //    注意：login-code 会轮换管理员 token，此处需用密码重新登录拿到有效 token 再操作配置
    const relog = await api('POST', '/api/admin/login', { body: { username: 'admin1', password: 'secret1' } });
    const token2 = relog.data && relog.data.token;
    ok(relog.status === 200 && token2, '密码重新登录拿到有效 token（login-code 已轮换旧 token）', relog);
    const dis = await api('POST', '/api/admin/email-config', { token: token2, body: { enabled: false, jsonTransport: false } });
    ok(dis.status === 200 && dis.data.ok, '关闭邮件服务（验证门禁后）', dis);
    const noMail = await api('POST', '/api/email/send-code', { body: { email: TEST_EMAIL, purpose: 'admin-login' } });
    ok(noMail.status === 400 && /邮件服务未就绪/.test(noMail.data.error || ''), '邮件未就绪时邮箱验证码登录发码被拒', noMail);
    await api('POST', '/api/admin/email-config', { token, body: { enabled: true, jsonTransport: true } });
  } catch (e) {
    ok(false, '异常：' + e.message);
  } finally {
    try { srv.kill(); } catch (e) {}
    killPort(PORT);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log('\n==========================================');
  console.log(fail === 0 ? `管理员验证码登录守卫全部通过 ✅ (${pass} 项)` : `存在 ${fail} 项失败 ❌`);
  if (fails.length) console.log(fails.join('\n'));
  console.log('==========================================');
  process.exit(fail === 0 ? 0 : 1);
})();
