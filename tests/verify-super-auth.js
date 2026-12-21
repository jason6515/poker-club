#!/usr/bin/env node
/**
 * 安全加固回归守卫（super-auth）：清空数据 / 查看或轮换 API 密钥 / 新增管理员 的二次身份验证 + API 密钥加密存储 + 大额告警阈值。
 * 自包含：本套件自行拉起服务器（临时 DATA_DIR，POKER_API_KEY_DISABLED=1），跑完自动退出。
 *   node tests/verify-super-auth.js [port]
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.argv[2] || 19097);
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
function startServer(dataDir, envExtra) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['server/sync-server.js'], {
      cwd: ROOT,
      // 显式清空回归专用的「功能开关门禁放开」开关：本套件必须验证真实门禁规则
      env: { ...process.env, DATA_DIR: dataDir, PORT: String(PORT), POKER_CONFIG_AUTH_DISABLED: '', ...(envExtra || {}) },
      stdio: 'ignore',
    });
    waitHttp(BASE + '/api/admin/status', 25000).then(ok2 => resolve(ok2 ? child : null));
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

const TEST_EMAIL = 'sup@example.com';

// 初始化超管 + 开启邮件测试模式 + 绑定邮箱（返回 token）
async function bootstrapSuper() {
  const setup = await api('POST', '/api/admin/setup', { body: { username: 'super1', password: 'secret1' } });
  if (!setup.data || !setup.data.token) return { err: '初始化超管失败', setup };
  const token = setup.data.token;
  const ec = await api('POST', '/api/admin/email-config', { token, body: { enabled: true, jsonTransport: true } });
  if (!ec.data || !ec.data.ok) return { err: '开启邮件测试模式失败', ec };
  await api('POST', '/api/email/send-code', { token, body: { purpose: 'admin-bind', email: TEST_EMAIL, adminUsername: 'super1' } });
  const peek = await api('POST', '/api/email/peek-code', { token, body: { email: TEST_EMAIL } });
  if (!peek.data || !peek.data.code) return { err: '邮箱验证码不可 peek（测试模式异常）', peek };
  const bind = await api('POST', '/api/admin/bind-email', { token, body: { username: 'super1', email: TEST_EMAIL, code: peek.data.code } });
  if (!bind.data || !bind.data.ok) return { err: '绑定超管邮箱失败', bind };
  return { token };
}

// 走 super-privilege 验证拿一次性特权票据
async function doSuperAuth(token) {
  const st = await api('GET', '/api/admin/super-auth/status', { token });
  if (!st.data || !st.data.isSuper || !st.data.channels || !st.data.channels.email) return { err: 'super-auth/status 异常', st };
  const send = await api('POST', '/api/admin/super-auth/send-code', { token, body: { via: 'email' } });
  if (!send.data || !send.data.ok) return { err: 'super-auth 发码失败', send };
  const peek = await api('POST', '/api/email/peek-code', { token, body: { email: TEST_EMAIL } });
  if (!peek.data || !peek.data.code) return { err: 'super-privilege 验证码不可 peek', peek };
  const verify = await api('POST', '/api/admin/super-auth/verify', { token, body: { via: 'email', code: peek.data.code } });
  if (!verify.data || !verify.data.ok || !verify.data.superTicket) return { err: 'super-auth 验证失败', verify };
  return { superTicket: verify.data.superTicket };
}

// 取票（带重发间隔兜底）：撞上「请 N 秒后再发送验证码」时等待窗口后重试一次
async function doSuperAuthRetry(token) {
  let r = await doSuperAuth(token);
  if (!r.superTicket && r.send && r.send.data && /秒后再发送/.test(String(r.send.data.error || ''))) {
    console.log('  · 撞上验证码重发间隔，等待 62s 后重试…');
    await sleep(62000);
    r = await doSuperAuth(token);
  }
  if (!r.superTicket && r.err) ok(false, '取超管票据失败：' + r.err, r.send || r.peek || r.verify);
  return r;
}

async function runSuite(label, dataDir, seedApiKey) {
  console.log('\n########## ' + label + ' ##########');
  const cfgPath = path.join(dataDir, 'config.json');
  if (seedApiKey) {
    // 预置明文密钥，验证启动时自动加密落盘
    fs.writeFileSync(cfgPath, JSON.stringify({
      apiKey: seedApiKey, email: { enabled: false, jsonTransport: false },
    }, null, 2));
  }
  const srv = await startServer(dataDir);
  if (!srv) { ok(false, label + '：服务器启动失败'); return; }
  // 启动瞬间（任何设置保存之前）的磁盘状态：密钥必须是密文、且不得存在明文 apiKey 字段。
  // 该断言专门拦截「仅内存迁移、磁盘未回写」类缺陷（曾因 saveJSON 依赖的 const 晚声明触发 TDZ 而被静默吞掉）。
  {
    let rawImmediate = '';
    try { rawImmediate = fs.readFileSync(cfgPath, 'utf8'); } catch (e) { rawImmediate = ''; }
    const hasEnc = /apiKeyEnc/.test(rawImmediate);
    const hasPlainField = /"apiKey"\s*:/.test(rawImmediate);
    if (seedApiKey) {
      ok(hasEnc && !rawImmediate.includes(seedApiKey) && !hasPlainField,
        '启动迁移立即回写磁盘（预置明文即刻消失，不依赖后续保存动作）',
        { hasEnc, hasPlainField, hasSeed: rawImmediate.includes(seedApiKey) });
    } else if (process.env.POKER_API_KEY_DISABLED !== '1') {
      // 仅在「非测试开放模式」下才会自动生成密钥，此时必须加密落盘
      ok(hasEnc && !hasPlainField,
        '首次启动自动生成的密钥即加密落盘（磁盘无明文 apiKey 字段）',
        { hasEnc, hasPlainField, exists: !!rawImmediate });
    } else {
      console.log('· 跳过「首次自动生成即加密落盘」断言（当前为 POKER_API_KEY_DISABLED=1 开放模式，不会自动生成密钥）');
    }
  }
  try {
    const boot = await bootstrapSuper();
    if (boot.err) { ok(false, label + '：引导失败 - ' + boot.err, boot.setup || boot.ec || boot.bind || boot.st || boot.send || boot.peek || boot.verify); return; }
    const { token } = boot;

    // ⑥（seed 专属，必须在任何生成之前）启动迁移后：落盘已加密、明文消失、且可解密回原明文
    if (seedApiKey) {
      const raw0 = fs.readFileSync(cfgPath, 'utf8');
      ok(/apiKeyEnc/.test(raw0) && !raw0.includes(seedApiKey), 'API 密钥已加密落盘（apiKeyEnc 存在且明文消失）', { hasEnc: /apiKeyEnc/.test(raw0), hasPlain: raw0.includes(seedApiKey) });
      const tPre = await doSuperAuth(token);
      if (tPre.err) { ok(false, label + '：生成前解密获取票据失败 - ' + tPre.err); return; }
      const preView = await api('GET', '/api/admin/api-key', { token, superTicket: tPre.superTicket });
      ok(preView.data && preView.data.apiKey === seedApiKey, '加密存储可正确解密回原明文（生成前）', preView.data);
    }

    // ① 生成/轮换密钥需验证，明文仅此刻返回
    const tGen = await doSuperAuth(token);
    if (tGen.err) { ok(false, label + '：获取生成用票据失败 - ' + tGen.err); return; }
    const gen = await api('POST', '/api/admin/api-key', { token, superTicket: tGen.superTicket, body: {} });
    ok(gen.status === 200 && gen.data && gen.data.ok && !!gen.data.apiKey, '生成/轮换 API 密钥需超管验证且返回明文', gen.data);
    const genKey = gen.data && gen.data.apiKey;

    // ② 查看密钥需验证（用全新票据），返回明文+掩码
    const tView = await doSuperAuth(token);
    if (tView.err) { ok(false, label + '：获取查看用票据失败 - ' + tView.err); return; }
    const view = await api('GET', '/api/admin/api-key', { token, superTicket: tView.superTicket });
    ok(view.status === 200 && view.data && view.data.ok && view.data.apiKey === genKey && !!view.data.masked, '查看 API 密钥需超管验证且返回明文+掩码', view.data);

    // ③ 一次性票据用后即焚：再用 tView 查看应失败
    const viewReuse = await api('GET', '/api/admin/api-key', { token, superTicket: tView.superTicket });
    ok(viewReuse.status === 403 && viewReuse.data && viewReuse.data.needSuperAuth === true, '一次性特权票据用后即焚（重复消费被拒）', viewReuse.data);

    // ④ 无票据：查看/生成/重置/新增 一律 403 needSuperAuth
    const viewNo = await api('GET', '/api/admin/api-key', { token });
    ok(viewNo.status === 403 && viewNo.data && viewNo.data.needSuperAuth === true, '未验证查看密钥被拒(needSuperAuth)', viewNo.data);
    const genNo = await api('POST', '/api/admin/api-key', { token, body: {} });
    ok(genNo.status === 403 && genNo.data && genNo.data.needSuperAuth === true, '未验证轮换密钥被拒(needSuperAuth)', genNo.data);
    const resetNo = await api('POST', '/api/admin/reset-data', { token, body: { confirm: 'RESET', mode: 'business' } });
    ok(resetNo.status === 403 && resetNo.data && resetNo.data.needSuperAuth === true, '未验证清空数据被拒(needSuperAuth)', resetNo.data);
    const addNo = await api('POST', '/api/admin/add', { token, body: { username: 'mgr2', password: 'secret2' } });
    ok(addNo.status === 403 && addNo.data && addNo.data.needSuperAuth === true, '未验证新增管理员被拒(needSuperAuth)', addNo.data);

    // ⑤ 大额告警阈值（large-op-alert）
    const smallAmt = await api('POST', '/api/admin/large-op-alert', { token, body: { type: 'recharge', amount: 500, target: 'x', note: '' } });
    ok(smallAmt.data && smallAmt.data.alerted === false, '充值 500 元未达大额阈值(不告警)', smallAmt.data);
    const bigAmt = await api('POST', '/api/admin/large-op-alert', { token, body: { type: 'recharge', amount: 1500, target: 'x', note: '' } });
    ok(bigAmt.data && bigAmt.data.alerted === true, '充值 1500 元达大额阈值(告警)', bigAmt.data);
    ok(bigAmt.data && bigAmt.data.sent >= 1, '大额充值告警已实际投递给超管（邮件已发出，sent≥1）', bigAmt.data);
    const smallCnt = await api('POST', '/api/admin/large-op-alert', { token, body: { type: 'ticket', count: 5, target: 'x', note: '' } });
    ok(smallCnt.data && smallCnt.data.alerted === false, '发放 5 张门票未达大额阈值(不告警)', smallCnt.data);
    const bigCnt = await api('POST', '/api/admin/large-op-alert', { token, body: { type: 'ticket', count: 15, target: 'x', note: '' } });
    ok(bigCnt.data && bigCnt.data.alerted === true, '发放 15 张门票达大额阈值(告警)', bigCnt.data);
    ok(bigCnt.data && bigCnt.data.sent >= 1, '大额发放门票告警已实际投递给超管（sent≥1）', bigCnt.data);

    // ⑧ 功能开关类（邮件 / 短信 / 充值·支付 / 大额告警）统一规则：
    //    原本关闭 → 开启 免验证；已开启后 关闭 / 改参数 必须超管二次身份验证。
    // 邮件服务：bootstrapSuper 已开启 → 改参数应被拒（免票据）
    const emMod = await api('POST', '/api/admin/email-config', { token, body: { enabled: true, jsonTransport: true, host: 'smtp.changed.test', port: 465, secure: true, user: TEST_EMAIL, from: TEST_EMAIL } });
    ok(emMod.status === 403 && emMod.data.needSuperAuth === true, '功能开关：邮件服务「已开启」后改参数需验证', emMod.data);
    // 短信服务：当前关闭 → 开启免验证；再改参数应被拒
    const smsOn = await api('POST', '/api/admin/sms-config', { token, body: { enabled: true, provider: 'mock', authEnabled: false, codeLen: 6, ttlSec: 600, resendSec: 60, p: {} } });
    ok(smsOn.status === 200 && smsOn.data.ready === true, '功能开关：短信服务「关闭 → 开启」免验证（模拟模式已就绪）', smsOn.data);
    const smsMod = await api('POST', '/api/admin/sms-config', { token, body: { enabled: true, provider: 'mock', authEnabled: false, codeLen: 6, ttlSec: 600, resendSec: 30, p: {} } });
    ok(smsMod.status === 403 && smsMod.data.needSuperAuth === true, '功能开关：短信服务「已开启」后改参数需验证', smsMod.data);
    // 充值 / 支付：关闭 → 开启免验证；已开启后改参数 / 关闭需验证；带票据可关闭
    const rcOn = await api('POST', '/api/admin/recharge-config', { token, body: { enabled: true, minAmount: 10, maxAmount: 1000, channels: {} } });
    ok(rcOn.status === 200, '功能开关：充值 / 支付「关闭 → 开启」免验证', rcOn.data);
    const rcMod = await api('POST', '/api/admin/recharge-config', { token, body: { enabled: true, minAmount: 20, maxAmount: 1000, channels: {} } });
    ok(rcMod.status === 403 && rcMod.data.needSuperAuth === true, '功能开关：充值 / 支付「已开启」后改参数需验证', rcMod.data);
    const rcOffNo = await api('POST', '/api/admin/recharge-config', { token, body: { enabled: false, minAmount: 20, maxAmount: 1000, channels: {} } });
    ok(rcOffNo.status === 403 && rcOffNo.data.needSuperAuth === true, '功能开关：充值 / 支付「已开启」后关闭需验证', rcOffNo.data);
    const tRc = await doSuperAuthRetry(token);
    const rcOff = await api('POST', '/api/admin/recharge-config', { token, superTicket: tRc.superTicket, body: { enabled: false, minAmount: 20, maxAmount: 1000, channels: {} } });
    ok(rcOff.status === 200 && rcOff.data.config.enabled === false, '功能开关：带票据可成功关闭（充值 / 支付）', rcOff.data);

    // ⑨ 大额告警「开关 + 阈值」：默认开启；关闭 / 改阈值需验证；关闭后不发送；重新开启免验证
    const la0 = await api('GET', '/api/admin/large-op-alert-config', { token });
    ok(la0.status === 200 && la0.data.config && la0.data.config.enabled === true, '大额告警默认开启且配置可读', la0.data);
    const laOffNo = await api('POST', '/api/admin/large-op-alert-config', { token, body: { enabled: false } });
    ok(laOffNo.status === 403 && laOffNo.data.needSuperAuth === true, '大额告警：「已开启」后关闭需验证', laOffNo.data);
    const tLa = await doSuperAuthRetry(token);
    const laOff = await api('POST', '/api/admin/large-op-alert-config', { token, superTicket: tLa.superTicket, body: { enabled: false, rechargeAmount: 5000, ticketCount: 10 } });
    ok(laOff.status === 200 && laOff.data.config.enabled === false && laOff.data.config.rechargeAmount === 5000, '大额告警：带票据可关闭并修改阈值', laOff.data);
    const alertOff = await api('POST', '/api/admin/large-op-alert', { token, body: { type: 'recharge', amount: 9000, target: 'x', note: '' } });
    ok(alertOff.data && alertOff.data.alerted === false && alertOff.data.disabled === true, '大额告警「关闭」后一律不发送', alertOff.data);
    const laOn = await api('POST', '/api/admin/large-op-alert-config', { token, body: { enabled: true, rechargeAmount: 5000, ticketCount: 10 } });
    ok(laOn.status === 200 && laOn.data.config.enabled === true, '大额告警：「关闭 → 开启」免验证', laOn.data);
    const alertBelow = await api('POST', '/api/admin/large-op-alert', { token, body: { type: 'recharge', amount: 3000, target: 'x', note: '' } });
    ok(alertBelow.data && alertBelow.data.alerted === false, '大额告警：低于自定义阈值(5000)不发送', alertBelow.data);
    const alertAbove = await api('POST', '/api/admin/large-op-alert', { token, body: { type: 'recharge', amount: 6000, target: 'x', note: '' } });
    ok(alertAbove.data && alertAbove.data.alerted === true && alertAbove.data.sent >= 1, '大额告警：达到自定义阈值即发送（sent≥1）', alertAbove.data);

    // ⑩ 超管身份验证支持「手机验证码」渠道（短信服务就绪 + 超管已绑手机号），与邮箱二选一
    const PHONE = '13800001111';
    const bindSend = await api('POST', '/api/phone/send-code', { token, body: { phone: PHONE, purpose: 'admin-bind', adminUsername: 'super1' } });
    ok(bindSend.status === 200, '绑定手机号：发送验证码', bindSend.data);
    const bindPeek = await api('POST', '/api/phone/peek-code', { token, body: { phone: PHONE } });
    const bindRes = await api('POST', '/api/admin/bind-phone', { token, body: { username: 'super1', phone: PHONE, code: bindPeek.data && bindPeek.data.code } });
    ok(bindRes.status === 200, '超管绑定手机号成功', bindRes.data);
    const st2 = await api('GET', '/api/admin/super-auth/status', { token });
    ok(st2.data && st2.data.channels && st2.data.channels.phone === true, '超管身份验证新增手机验证码渠道（channels.phone=true）', st2.data);
    let phSend = await api('POST', '/api/admin/super-auth/send-code', { token, body: { via: 'phone' } });
    if (phSend.status !== 200 && /秒后再发送/.test(String((phSend.data || {}).error || ''))) {
      await sleep(62000);
      phSend = await api('POST', '/api/admin/super-auth/send-code', { token, body: { via: 'phone' } });
    }
    ok(phSend.status === 200, '手机渠道：发送超管验证码', phSend.data);
    const phPeek = await api('POST', '/api/phone/peek-code', { token, body: { phone: PHONE } });
    const phVerify = await api('POST', '/api/admin/super-auth/verify', { token, body: { via: 'phone', code: phPeek.data && phPeek.data.code } });
    ok(phVerify.status === 200 && !!phVerify.data.superTicket, '手机验证码可完成超管身份验证并签发一次性票据', phVerify.data);
    const smsOff = await api('POST', '/api/admin/sms-config', { token, superTicket: phVerify.data && phVerify.data.superTicket, body: { enabled: false, provider: 'mock', authEnabled: false, codeLen: 6, ttlSec: 600, resendSec: 60, p: {} } });
    ok(smsOff.status === 200 && smsOff.data.config.enabled === false, '手机渠道票据可执行敏感操作（关闭短信服务）', smsOff.data);

    // ⑪ 短信「没配置好」时，「手机验证」入口依然存在（与「更换邮箱 / 更换手机号」同口径：入口按已绑定给，
    //    服务是否就绪另算 ready），只是附带可执行的原因；此时发码给出针对性报错，而不是把入口整个藏掉。
    const stOff = await api('GET', '/api/admin/super-auth/status', { token });
    ok(stOff.data && stOff.data.channels && stOff.data.channels.phone === true,
      '短信服务关闭后手机验证入口仍在（channels.phone 按「已绑定」判定）', stOff.data && stOff.data.channels);
    ok(stOff.data && stOff.data.ready && stOff.data.ready.phone === false && stOff.data.ready.email === true,
      'status 分离「入口 channels」与「服务就绪 ready」', stOff.data && stOff.data.ready);
    ok(stOff.data && /未启用/.test(String(stOff.data.phoneHint || '')),
      '未启用短信服务时给出可执行原因（phoneHint）', stOff.data && stOff.data.phoneHint);
    const phOff = await api('POST', '/api/admin/super-auth/send-code', { token, body: { via: 'phone' } });
    ok(phOff.status === 400 && /未启用/.test(String(phOff.data.error || '')),
      '未就绪时手机发码返回具体原因（而非「未绑定」类误导提示）', phOff.data);

    // 复现线上截图场景：服务商为「SDK 预留」（腾讯云）——入口在、但发不出真实短信
    const smsSdk = await api('POST', '/api/admin/sms-config', { token, body: { enabled: true, provider: 'tencent', authEnabled: false, codeLen: 6, ttlSec: 600, resendSec: 60, p: { secretId: 'sid', secretKey: 'skey', signName: '签名', templateCode: '123456', region: 'ap-guangzhou' } } });
    ok(smsSdk.status === 200, '切到腾讯云（SDK 预留）配置成功（关闭 → 开启免验证）', smsSdk.data);
    const stSdk = await api('GET', '/api/admin/super-auth/status', { token });
    ok(stSdk.data && stSdk.data.channels.phone === true && stSdk.data.ready.phone === false,
      'SDK 预留服务商：手机验证入口仍在，仅标记「未就绪」', stSdk.data && { channels: stSdk.data.channels, ready: stSdk.data.ready });
    ok(stSdk.data && /SDK 预留/.test(String(stSdk.data.phoneHint || '')),
      'SDK 预留服务商给出针对性原因（改用 Webhook / 先切模拟模式）', stSdk.data && stSdk.data.phoneHint);
    const phSdk = await api('POST', '/api/admin/super-auth/send-code', { token, body: { via: 'phone' } });
    ok(phSdk.status === 400 && /SDK 预留/.test(String(phSdk.data.error || '')), 'SDK 预留时手机发码返回针对性原因', phSdk.data);
  } finally {
    try { srv.kill(); } catch (e) {}
    killPort(PORT);
  }
}

(async () => {
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-sa-a-'));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-sa-b-'));
  await runSuite('super-auth（自动生成密钥 + 门禁 + 一次性票据 + 大额阈值）', dirA, null);
  await runSuite('super-auth（预置明文密钥 → 启动加密 + 解密回放）', dirB, 'PLAINTEXT-KEY-XYZ-123');
  console.log('\n==========================================');
  console.log(fail === 0 ? `全部通过 ✅ (${pass} 断言)` : `存在 ${fail} 个失败 ❌ (通过 ${pass})`);
  fails.forEach(f => console.log('  - ' + f));
  console.log('==========================================');
  process.exit(fail ? 1 : 0);
})();
