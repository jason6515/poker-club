/**
 * 共享助手：为回归用例获取「超级管理员一次性特权票据」（superTicket）。
 * 流程与前端 requireSuperAuth / tests/verify-super-auth.js 完全一致：
 *   开启邮件测试模式(jsonTransport) → 确保超管已绑定邮箱（未绑定则自动绑定一个随机测试邮箱）→
 *   POST /api/admin/super-auth/send-code {via:'email'} → peek-code → POST /api/admin/super-auth/verify
 *   → { superTicket }（10 分钟内有效，用后即焚；校验失败的 400 请求不焚毁票据）。
 *
 * 用法：
 *   const { obtainSuperTicket } = require('./lib-super-auth');
 *   SUPER_TICKET = await obtainSuperTicket(BASE, ADMIN_TOKEN);
 *   // 之后在请求头携带 x-super-ticket: SUPER_TICKET
 */
async function obtainSuperTicket(BASE, adminToken, opts) {
  opts = opts || {};
  const email = opts.email || ('supertest-' + Math.random().toString(36).slice(2, 8) + '@test.local');
  const H = { 'Content-Type': 'application/json', 'x-admin-token': adminToken };
  const call = async (method, p, body) => {
    const res = await fetch(BASE + p, { method, headers: H, body: body ? JSON.stringify(body) : undefined });
    let d = {}; try { d = await res.json(); } catch (e) {}
    return { status: res.status, data: d };
  };

  // 1) 邮件测试模式（幂等；peek-code 仅测试模式可用）
  await call('POST', '/api/admin/email-config', { enabled: true, jsonTransport: true });

  // 2) 渠道状态：未绑定邮箱则先绑定（admin-bind 收码 → peek → bind-email）
  const st = await call('GET', '/api/admin/super-auth/status');
  if (!(st.data && st.data.channels && st.data.channels.email)) {
    const me = await call('GET', '/api/admin/verify');
    const username = me.data && me.data.username;
    if (!username) throw new Error('obtainSuperTicket: 无法解析管理员用户名 ' + JSON.stringify(me.data));
    const sc = await call('POST', '/api/email/send-code', { purpose: 'admin-bind', email, adminUsername: username });
    if (sc.status !== 200) throw new Error('obtainSuperTicket: 发送绑定验证码失败 ' + JSON.stringify(sc.data));
    const peek = await call('POST', '/api/email/peek-code', { email });
    const bind = await call('POST', '/api/admin/bind-email', { username, email, code: peek.data && peek.data.code });
    if (bind.status !== 200) throw new Error('obtainSuperTicket: 绑定超管邮箱失败 ' + JSON.stringify(bind.data));
  } else if (!opts.email) {
    throw new Error('obtainSuperTicket: 超管已绑定邮箱但未提供 opts.email（peek-code 需要明文邮箱地址），请传入绑定时使用的邮箱');
  }

  // 3) 超管身份验证：send-code(super-privilege) → peek → verify → superTicket
  const send = await call('POST', '/api/admin/super-auth/send-code', { via: 'email' });
  if (send.status !== 200) throw new Error('obtainSuperTicket: 发送超管验证码失败 ' + JSON.stringify(send.data));
  const peek2 = await call('POST', '/api/email/peek-code', { email });
  const verify = await call('POST', '/api/admin/super-auth/verify', { via: 'email', code: peek2.data && peek2.data.code });
  if (verify.status !== 200 || !(verify.data && verify.data.superTicket)) {
    throw new Error('obtainSuperTicket: 超管身份验证失败 ' + JSON.stringify(verify.data));
  }
  return verify.data.superTicket;
}

/**
 * 便捷封装：给敏感操作取票，并返回可直接合并进请求头的对象。
 * 默认会把「取票过程临时开启邮件服务」这一副作用还原（取票前先快照 email.enabled，取票后回填），
 * 否则同一套件后续的注册流程会被强制要求邮箱验证码（邮件服务一旦就绪即强制）。
 *
 * 用法：
 *   const { superTicketHeaders } = require('./lib-super-auth');
 *   const sh = await superTicketHeaders(BASE, ADMIN_TOKEN);
 *   await fetch(BASE + '/api/admin/add', { method:'POST', headers:{ ...sh, 'x-admin-token': T, 'Content-Type':'application/json' }, body });
 */
async function superTicketHeaders(BASE, adminToken, opts) {
  opts = opts || {};
  const H = { 'Content-Type': 'application/json', 'x-admin-token': adminToken };
  const call = async (method, p, body) => {
    const res = await fetch(BASE + p, { method, headers: H, body: body ? JSON.stringify(body) : undefined });
    let d = {}; try { d = await res.json(); } catch (e) {}
    return { status: res.status, data: d };
  };
  let before = null;
  if (opts.restoreEmail !== false) {
    const cur = await call('GET', '/api/admin/email-config');
    if (cur.status === 200 && cur.data && cur.data.config) before = !!cur.data.config.enabled;
  }
  const ticket = await obtainSuperTicket(BASE, adminToken, opts);
  if (before !== null) {
    try { await call('POST', '/api/admin/email-config', { enabled: before, jsonTransport: true }); } catch (e) { /* 还原失败不影响取票结果 */ }
  }
  return { 'x-super-ticket': ticket };
}

module.exports = { obtainSuperTicket, superTicketHeaders };
