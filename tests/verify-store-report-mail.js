/**
 * 验证：门店财务报表邮箱（店长可自助配置本店）+ 报表以台账实时出数
 * 运行: node tests/verify-store-report-mail.js （需先启动服务器，读 API_BASE）
 *
 * 覆盖：
 *  · GET/POST /api/admin/store/reportMail 读取与保存（收件人校验、开启需有效邮箱）
 *  · 分店管理员只能配置自己绑定门店；传别店 storeId 直接 403
 *  · 每次变更写操作审计日志（update_store_report_mail，含改前/改后收件人）
 *  · POST /api/admin/store/reportMail/send-now 立即发送（测试模式 jsonTransport，可 peek 发件箱）
 *  · 邮件只包含本门店报表（主题带门店名），且报表口径＝资产台账（新充值立刻反映 → 实时）
 */
const BASE = process.env.API_BASE || 'http://127.0.0.1:9123';
let passed = 0, failed = 0;
function ok(name, cond, detail) {
  if (cond) { passed++; console.log('  PASS  ' + name); }
  else { failed++; console.log('  FAIL  ' + name + (detail !== undefined ? '  -> ' + JSON.stringify(detail).slice(0, 400) : '')); }
}
let ADMIN_TOKEN = null;
async function api(path, options, extraHeaders) {
  const headers = Object.assign({ 'Content-Type': 'application/json' }, extraHeaders || {});
  if (ADMIN_TOKEN && path.startsWith('/api/admin/')) headers['x-admin-token'] = ADMIN_TOKEN;
  const res = await fetch(BASE + path, { headers, ...(options || {}) });
  let data = {}; try { data = await res.json(); } catch (e) {}
  return { status: res.status, data };
}
const T = () => Date.now();

(async () => {
  let r = await api('/api/admin/status');
  if (r.data.configured) r = await api('/api/admin/login', { method: 'POST', body: JSON.stringify({ username: 'admin', password: 'admin123' }) });
  else r = await api('/api/admin/setup', { method: 'POST', body: JSON.stringify({ username: 'admin', password: 'admin123' }) });
  ADMIN_TOKEN = r.data.token;
  ok('管理员就绪', !!ADMIN_TOKEN);

  r = await api('/api/admin/stores');
  const mainStore = ((r.data.stores || []).find(s => s.isMain) || (r.data.stores || [])[0] || {}).id;
  r = await api('/api/admin/stores', { method: 'POST', body: JSON.stringify({ name: '邮件B店' }) });
  const storeB = r.data.store && r.data.store.id;
  r = await api('/api/admin/stores', { method: 'POST', body: JSON.stringify({ name: '邮件C店' }) });
  const storeC = r.data.store && r.data.store.id;
  ok('门店就绪', !!mainStore && !!storeB && !!storeC, { mainStore, storeB, storeC });

  // 先注册用户（邮件服务一旦开启会要求邮箱验证码，故必须在开启前完成注册）
  const RUN = String(T()).slice(-7);
  const ph = n => '1' + String(Number(String(T()).slice(-9)) + n).padStart(10, '0');
  r = await api('/api/register', { method: 'POST', body: JSON.stringify({ nickname: '邮件甲' + RUN, phone: ph(1), password: 'abc123', email: 'maila' + RUN + '@test.local' }) });
  const uid = r.data.user && r.data.user.id;
  ok('用户注册就绪', !!uid, r.data);

  // 造台账数据：B 店充值 120、C 店充值 30（用于验证报表/邮件只含本店）
  await api('/api/admin/recharge', { method: 'POST', body: JSON.stringify({ userId: uid, amount: 120, storeId: storeB }) });
  await api('/api/admin/recharge', { method: 'POST', body: JSON.stringify({ userId: uid, amount: 30, storeId: storeC }) });

  // 邮件服务：测试模式（不真实投递，可 peek 发件箱）
  r = await api('/api/admin/email-config', { method: 'POST', body: JSON.stringify({ enabled: true, jsonTransport: true }) });
  ok('邮件服务已开启（测试模式）', r.status === 200, r.data);

  // ── 读取默认配置 ──
  r = await api('/api/admin/store/reportMail');
  ok('reportMail 可读', r.status === 200 && r.data.code === 200 && !!r.data.data.storeId, r.data.data);
  ok('默认未开启且无收件人', r.data.data.mail.enabled === false && (r.data.data.recipients || []).length === 0, r.data.data.mail);
  ok('邮件服务就绪标记为 true', r.data.data.emailReady === true, r.data.data.emailReady);
  ok('默认目标门店为主店', r.data.data.storeId === mainStore, r.data.data.storeId);

  // ── 参数校验 ──
  r = await api('/api/admin/store/reportMail', { method: 'POST', body: JSON.stringify({ storeId: mainStore, enabled: true, emailTo: 'not-an-email' }) });
  ok('非法邮箱被拒', r.status === 400, r.data);
  r = await api('/api/admin/store/reportMail', { method: 'POST', body: JSON.stringify({ storeId: mainStore, enabled: true, emailTo: '' }) });
  ok('开启但无有效收件人被拒', r.status === 400, r.data);

  // ── 保存（多收件人：逗号 / 分号 / 空格混用） ──
  r = await api('/api/admin/store/reportMail', { method: 'POST', body: JSON.stringify({ storeId: storeB, enabled: true, emailTo: 'boss@test.local; finance@test.local  ops@test.local', freq: 'daily', hour: 9, minute: 30 }) });
  ok('保存成功', r.status === 200 && r.data.code === 200, r.data);
  ok('多收件人被解析为 3 个', (r.data.data.recipients || []).length === 3, r.data.data.recipients);
  ok('收件人已去重去空格', r.data.data.recipients.join(',') === 'boss@test.local,finance@test.local,ops@test.local', r.data.data.recipients);
  r = await api('/api/admin/store/reportMail?storeId=' + storeB);
  ok('再次读取为已保存配置', r.data.data.mail.enabled === true && Number(r.data.data.mail.hour) === 9 && Number(r.data.data.mail.minute) === 30, r.data.data.mail);
  r = await api('/api/admin/store/reportMail?storeId=' + storeC);
  ok('各门店配置互相独立（C 店仍未开启）', r.data.data.mail.enabled === false && (r.data.data.recipients || []).length === 0, r.data.data.mail);

  // ── 操作审计日志（含改前/改后收件人） ──
  r = await api('/api/admin/log/operationLogList?operationType=update_store_report_mail');
  const logs = (r.data.data && r.data.data.list) || [];
  ok('配置变更写入操作审计日志', logs.length >= 1 && logs[0].targetStoreId === storeB, logs.slice(0, 1));
  ok('审计日志记录收件人变更', /boss@test\.local/.test(logs[0].requestParamJson || '') || /boss@test\.local/.test(logs[0].remark || ''), logs[0]);

  // ── 立即发送（测试模式 → 发件箱可核对） ──
  r = await api('/api/admin/store/reportMail/send-now', { method: 'POST', body: JSON.stringify({ storeId: storeB }) });
  ok('立即发送成功', r.status === 200 && (r.data.data.to || []).length === 3, r.data);
  ok('发送内容只含 B 店（主题带门店名）', (r.data.data.fileName || '').indexOf(storeB) >= 0, r.data.data.fileName);
  r = await api('/api/email/peek-outbox', { method: 'POST', body: JSON.stringify({ limit: 50 }) }, { 'x-admin-token': ADMIN_TOKEN });
  const box = (r.data && r.data.list) || [];
  const mail = box.find(m => /邮件B店/.test(m.subject || ''));
  ok('发件箱中出现「邮件B店 财务报表」邮件', !!mail, box.map(m => m.subject).slice(0, 3));
  ok('邮件收件人为配置的 3 个邮箱', /boss@test\.local/.test(mail && mail.to || ''), mail && mail.to);
  ok('邮件正文不含其他门店名（C 店）', !/邮件C店/.test(mail && mail.html || ''), 'ok');

  // ── 报表实时性：新增一笔充值后，报表与邮件立刻反映（无缓存） ──
  const before = (await api('/api/admin/report/storeFinanceReport?storeId=' + storeB)).data.data.rechargeTotal;
  await api('/api/admin/recharge', { method: 'POST', body: JSON.stringify({ userId: uid, amount: 55, storeId: storeB }) });
  const after = (await api('/api/admin/report/storeFinanceReport?storeId=' + storeB)).data.data.rechargeTotal;
  ok('报表实时反映新充值（+55，无缓存）', Number(after) === Number(before) + 55, { before, after });

  // ── 分店管理员：只能配置本店 ──
  const { superTicketHeaders } = require('./lib-super-auth');
  const SUPER_EMAIL = 'mail-super-' + Math.random().toString(36).slice(2, 8) + '@test.local';
  const sh = await superTicketHeaders(BASE, ADMIN_TOKEN, { email: SUPER_EMAIL });
  r = await api('/api/admin/add', { method: 'POST', body: JSON.stringify({ username: 'mailstore' + RUN, password: 'pass123456', role: 'storeadmin', storeIds: [storeB] }) }, sh);
  ok('新增门店管理员（绑定 B 店）', r.status === 200, r.data);
  const saveToken = ADMIN_TOKEN;
  r = await api('/api/admin/login', { method: 'POST', body: JSON.stringify({ username: 'mailstore' + RUN, password: 'pass123456' }) });
  ADMIN_TOKEN = r.data.token;
  ok('门店管理员登录', !!ADMIN_TOKEN, r.data);

  r = await api('/api/admin/store/reportMail');
  ok('店长读取到的是本店配置', r.data.data.storeId === storeB && r.data.data.canEdit === true, r.data.data);
  r = await api('/api/admin/store/reportMail?storeId=' + storeC);
  ok('店长传别店 storeId 被强制回到本店', r.data.data.storeId === storeB, r.data.data.storeId);
  r = await api('/api/admin/store/reportMail', { method: 'POST', body: JSON.stringify({ storeId: storeC, enabled: true, emailTo: 'x@test.local' }) });
  ok('店长改别店报表邮箱被拒（403）', r.status === 403, r.data);
  r = await api('/api/admin/store/reportMail', { method: 'POST', body: JSON.stringify({ enabled: true, emailTo: 'store-owner@test.local', freq: 'weekly', hour: 8, minute: 0 }) });
  ok('店长可自行设置本店邮箱（免超管票据）', r.status === 200 && r.data.data.recipients.join() === 'store-owner@test.local', r.data);
  r = await api('/api/admin/store/reportMail/send-now', { method: 'POST', body: JSON.stringify({ storeId: storeC }) });
  ok('店长对别店「立即发送」被拒', r.status === 403, r.data);
  r = await api('/api/admin/store/reportMail/send-now', { method: 'POST', body: JSON.stringify({}) });
  ok('店长对本店「立即发送」成功', r.status === 200 && (r.data.data.to || []).join() === 'store-owner@test.local', r.data);
  ADMIN_TOKEN = saveToken;

  console.log('\n结果: ' + passed + ' 通过, ' + failed + ' 失败');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
