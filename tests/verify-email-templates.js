#!/usr/bin/env node
/**
 * 邮件 / 短信「验证码文案口径」+「定时报表邮件推送」回归守卫。
 *
 * 覆盖两类容易出错的地方：
 *  A. 验证码模板口径：每个用途（含 super-privilege 超管身份验证）都必须有专属标题与动作描述，
 *     绝不能落到兜底后张冠李戴（历史缺陷：关闭短信服务时发出的身份验证邮件写成「注册验证码」）。
 *  B. 定时报表邮件推送：收件人支持多邮箱（逗号 / 分号 / 空格，去重、剔除非法）；
 *     已开启后「改收件人 / 关闭推送」必须超管二次身份验证，首次开启与未开启时调参免验证。
 *
 * 自包含：自行拉起服务器（临时 DATA_DIR，POKER_API_KEY_DISABLED=1，显式关闭 POKER_CONFIG_AUTH_DISABLED）。
 * 注意：邮箱验证码有 60 秒重发间隔，本套件复用「一次发码」既核对实发内容又换票据，故运行约 1 分钟。
 *   node tests/verify-email-templates.js [port]
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.argv[2] || 19211);
const BASE = 'http://127.0.0.1:' + PORT;
process.env.POKER_API_KEY_DISABLED = '1';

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
      // 显式关掉回归专用的「功能开关门禁放开」：本套件要验证真实门禁规则
      env: { ...process.env, DATA_DIR: dataDir, PORT: String(PORT), POKER_CONFIG_AUTH_DISABLED: '' },
      stdio: 'ignore',
    });
    waitHttp(BASE + '/api/admin/status', 25000).then(up => resolve(up ? child : null));
  });
}

async function api(method, p, opts) {
  opts = opts || {};
  const headers = { 'Content-Type': 'application/json' };
  if (opts.token) headers['x-admin-token'] = opts.token;
  if (opts.superTicket) headers['x-super-ticket'] = opts.superTicket;
  const r = await fetch(BASE + p, { method, headers, body: opts.body ? JSON.stringify(opts.body) : undefined });
  let data = {};
  try { data = await r.json(); } catch (e) {}
  return { status: r.status, data };
}

const TEST_EMAIL = 'mail-tpl@example.com';

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-mailtpl-'));
  const srv = await startServer(dir);
  if (!srv) { console.log('服务器启动失败'); process.exit(1); }
  try {
    // ── 引导：超管 + 邮件测试模式 + 绑定邮箱 ──
    const setup = await api('POST', '/api/admin/setup', { body: { username: 'super1', password: 'secret1' } });
    ok(setup.status === 200 && setup.data.token, '初始化超管', setup.data);
    const token = setup.data.token;
    if (!token) throw new Error('初始化失败');
    await api('POST', '/api/admin/email-config', { token, body: { enabled: true, jsonTransport: true } });
    await api('POST', '/api/email/send-code', { token, body: { purpose: 'admin-bind', email: TEST_EMAIL, adminUsername: 'super1' } });
    const pk = await api('POST', '/api/email/peek-code', { token, body: { email: TEST_EMAIL } });
    const bind = await api('POST', '/api/admin/bind-email', { token, body: { username: 'super1', email: TEST_EMAIL, code: pk.data && pk.data.code } });
    ok(bind.status === 200, '绑定超管邮箱', bind.data);

    // ══ A. 验证码用途 → 文案 全面自查（穷举所有用途）══
    console.log('\n── A) 验证码用途文案（穷举全部用途）──');
    const prev = await api('POST', '/api/email/code-preview', { token, body: {} });
    const list = (prev.data && prev.data.list) || [];
    const emailList = list.filter(x => x.channel === 'email');
    const phoneList = list.filter(x => x.channel === 'phone');
    ok(prev.status === 200 && emailList.length >= 11 && phoneList.length >= 11,
      '自查接口返回全部邮箱 / 短信用途文案', { email: emailList.length, phone: phoneList.length });

    const sp = emailList.find(x => x.purpose === 'super-privilege');
    ok(!!sp, '邮箱侧已登记 super-privilege（超管身份验证）用途');
    ok(!!sp && sp.title === '超管身份验证码' && /超级管理员/.test(sp.action || ''),
      'super-privilege 邮件标题/动作为「超管身份验证码 / 验证超级管理员身份…」', sp && { title: sp.title, action: sp.action });
    ok(!!sp && !/注册/.test(sp.subject || '') && !/注册/.test(sp.text || ''),
      'super-privilege 邮件主题与正文均不含「注册」', sp && { subject: sp.subject });

    const spPhone = phoneList.find(x => x.purpose === 'super-privilege');
    ok(!!spPhone && spPhone.title === '超管身份验证码', '短信侧 super-privilege 文案同样正确', spPhone && spPhone.title);

    const regEmails = emailList.filter(x => /注册/.test(x.title));
    ok(regEmails.length === 1 && regEmails[0].purpose === 'register',
      '邮箱侧只有 register 的标题含「注册」（其余用途不会张冠李戴）', regEmails.map(x => x.purpose));
    const regPhones = phoneList.filter(x => /注册/.test(x.title));
    ok(regPhones.length === 1 && regPhones[0].purpose === 'register',
      '短信侧同样只有 register 含「注册」', regPhones.map(x => x.purpose));

    const noTitle = emailList.concat(phoneList).filter(x => !x.title || !x.action);
    ok(noTitle.length === 0, '不存在标题 / 动作描述缺失的用途（无兜底漏网）', noTitle.map(x => x.purpose));
    const mismatched = emailList.filter(x => String(x.subject || '').indexOf(x.title) < 0);
    ok(mismatched.length === 0, '每个邮箱用途的主题都包含自身标题', mismatched.map(x => x.purpose));

    // 真机核对：实际发出的超管身份验证邮件（问题现场）。发码一次，既核对内容又换票据。
    // 注：邮箱验证码有 60 秒重发间隔，绑定邮箱时已发过一次，这里需等过窗口。
    const waited = await api('POST', '/api/admin/super-auth/send-code', { token, body: { via: 'email' } });
    let sendSp = waited;
    if (sendSp.status !== 200 && /秒后再发送/.test(String((sendSp.data || {}).error || ''))) {
      console.log('  · 等待验证码重发窗口（60s）…');
      await sleep(62000);
      sendSp = await api('POST', '/api/admin/super-auth/send-code', { token, body: { via: 'email' } });
    }
    ok(sendSp.status === 200, '发送超管身份验证邮件', sendSp.data);
    await sleep(500);
    const ob = await api('POST', '/api/email/peek-outbox', { token, body: { to: TEST_EMAIL, limit: 3 } });
    const last = ob.data && ob.data.list && ob.data.list[0];
    ok(!!last, '测试模式「模拟发件箱」可读到刚发出的邮件', ob.data && ob.data.total);
    ok(!!last && /超管身份验证码/.test(last.subject || '') && !/注册/.test(last.subject || ''),
      '实发邮件主题为「超管身份验证码」（问题现场已修复）', last && last.subject);
    ok(!!last && /验证超级管理员身份/.test(String(last.html || '') + String(last.text || '')),
      '实发邮件正文动作为「验证超级管理员身份…」', last && String(last.text || '').slice(0, 60));

    // 互补用途 admin-verify-for-phone：曾因不在白名单被拒「不支持的验证码用途」
    const avp = await api('POST', '/api/email/send-code', { token, body: { purpose: 'admin-verify-for-phone', email: TEST_EMAIL, adminUsername: 'super1' } });
    const rejected = avp.status === 400 && /不支持的验证码用途/.test(String((avp.data || {}).error || ''));
    ok(!rejected, 'admin-verify-for-phone 已被白名单接受（不再 400「不支持的验证码用途」）', avp.data);

    // 用刚才那封验证码换一次性超管票据（供 B 段使用，避免再次发码）
    const peekSp = await api('POST', '/api/email/peek-code', { token, body: { email: TEST_EMAIL } });
    const verifySp = await api('POST', '/api/admin/super-auth/verify', { token, body: { via: 'email', code: peekSp.data && peekSp.data.code } });
    const TICKET = verifySp.data && verifySp.data.superTicket;
    ok(!!TICKET, '超管身份验证通过并签发一次性票据', verifySp.data && { via: verifySp.data.via });

    // ══ B. 定时报表：多邮箱 + 邮件推送门禁 ══
    console.log('\n── B) 定时报表邮件推送：多邮箱解析 + 超管二次身份验证 ──');
    const baseCfg = { enabled: false, freq: 'daily', hour: 23, minute: 30, outDir: '' };
    const messy = 'a@x.com; b@y.com，c@z.com  d@w.com, a@x.com, not-an-email';
    const exp = ['a@x.com', 'b@y.com', 'c@z.com', 'd@w.com'];

    // 推送尚未开启 → 调整待用配置免验证
    const r0 = await api('POST', '/api/admin/report-config', { token, body: { config: Object.assign({}, baseCfg, { emailEnabled: false, emailTo: 'z@x.com' }) } });
    ok(r0.status === 200 && !r0.data.needSuperAuth, '推送未开启时调整待用收件人免验证', r0.status);

    const r1 = await api('POST', '/api/admin/report-config', { token, body: { config: Object.assign({}, baseCfg, { emailEnabled: true, emailTo: messy }) } });
    ok(r1.status === 200 && JSON.stringify(r1.data.recipients) === JSON.stringify(exp),
      '多邮箱解析：逗号/分号/全角逗号/空格分隔 + 去重 + 剔除非法地址', r1.data && r1.data.recipients);
    ok(!!(r1.data && r1.data.config) && r1.data.config.emailTo === exp.join(','),
      '落库收件人统一为逗号分隔的规范形式', r1.data && r1.data.config && r1.data.config.emailTo);

    const r2 = await api('POST', '/api/admin/report-config', { token, body: { config: Object.assign({}, baseCfg, { emailEnabled: true, emailTo: 'only@x.com' }) } });
    ok(r2.status === 403 && r2.data.needSuperAuth === true, '「已开启」后修改收件人需超管身份验证', r2.data);

    const r3 = await api('POST', '/api/admin/report-config', { token, body: { config: Object.assign({}, baseCfg, { freq: 'weekly', hour: 22, emailEnabled: true, emailTo: exp.join(',') }) } });
    ok(r3.status === 200 && !r3.data.needSuperAuth, '邮件字段未变时（仅改频率）无需验证', r3.status);
    ok(r3.status === 200 && r3.data.config.freq === 'weekly', '非邮件字段可正常保存', r3.data && r3.data.config.freq);

    if (!TICKET) { ok(false, 'B 段需要一次性票据（上一步未取得）'); }
    else {
      const r4 = await api('POST', '/api/admin/report-config', { token, superTicket: TICKET, body: { config: Object.assign({}, baseCfg, { emailEnabled: true, emailTo: 'n1@x.com, n2@y.com' }) } });
      ok(r4.status === 200 && r4.data.recipients && r4.data.recipients.length === 2, '带票据可修改收件人（多邮箱）', r4.data && r4.data.recipients);
    }

    const r5 = await api('POST', '/api/admin/report-config', { token, body: { config: Object.assign({}, baseCfg, { emailEnabled: false, emailTo: 'n1@x.com,n2@y.com' }) } });
    ok(r5.status === 403 && r5.data.needSuperAuth === true, '「已开启」后关闭邮件推送需超管身份验证', r5.data);

    const r7 = await api('POST', '/api/admin/report-config', { token, body: { config: Object.assign({}, baseCfg, { emailEnabled: true, emailTo: '  ,,; ' }) } });
    ok(r7.status === 400 && /收件邮箱/.test(String((r7.data || {}).error || '')), '启用推送但无有效收件人时给出明确报错', r7.data);
  } catch (e) {
    ok(false, '套件执行异常：' + e.message);
  } finally {
    try { srv.kill(); } catch (e) {}
    killPort(PORT);
    console.log('\n==========================================');
    console.log(fail === 0 ? `全部通过 ✅ (${pass} 断言)` : `存在 ${fail} 个失败 ❌ (通过 ${pass})`);
    fails.forEach(f => console.log('  - ' + f));
    console.log('==========================================');
    process.exit(fail ? 1 : 0);
  }
})();
