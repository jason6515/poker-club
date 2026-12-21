/**
 * 验证：分层资产「统一流水台账 + 权限 + 幂等 + 核销优先级 + 对账」
 * 运行: node tests/verify-asset-ledger.js （需先启动服务器，读 API_BASE / WS_URL）
 *
 * 覆盖需求（用户资产分层存储 / 数据准确性 / 权限 / 流水 / 操作日志 / 报表）：
 *  · 资产台账字段完整：assetType(+code) / bizType / bizId / changeAmount / before / after / storeId
 *  · 门店资产填 storeId，全局资产（周票/月票/邀请函）storeId 为 null
 *  · 后台统一调账：超管二次验证门禁 + 备注必填 + 幂等（同 bizId 不重复入账）+ 双日志
 *  · 消费核销固定优先级：门店余额 → 门店门票 → 周票 → 月票 → 邀请函；跨店资产不可动用；bizNo 幂等
 *  · 分店管理员行级权限：只能看本店隔离资产流水 + 全局资产流水
 *  · 对账：以台账为准核对快照（期初 = 快照 − 台账净额）
 *  · 用户端仅能查看本人流水（user_id 从 token 解析）
 */
const BASE = process.env.API_BASE || 'http://127.0.0.1:9123';
let passed = 0, failed = 0;
function ok(name, cond, detail) {
  if (cond) { passed++; console.log('  PASS  ' + name); }
  else { failed++; console.log('  FAIL  ' + name + (detail !== undefined ? '  -> ' + JSON.stringify(detail) : '')); }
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
async function reg(nickname, phone, email) {
  const r = await api('/api/register', { method: 'POST', body: JSON.stringify({ nickname, phone, password: 'abc123', email }) });
  return { token: r.data.token, id: r.data.user && r.data.user.id, res: r };
}

(async () => {
  // ── 管理员就绪 ──
  let r = await api('/api/admin/status');
  if (r.data.configured) r = await api('/api/admin/login', { method: 'POST', body: JSON.stringify({ username: 'admin', password: 'admin123' }) });
  else r = await api('/api/admin/setup', { method: 'POST', body: JSON.stringify({ username: 'admin', password: 'admin123' }) });
  ADMIN_TOKEN = r.data.token;
  ok('管理员就绪', !!ADMIN_TOKEN);

  // ── 门店：主店 + B 店 + C 店 ──
  r = await api('/api/admin/stores');
  const mainStore = ((r.data.stores || []).find(s => s.isMain) || (r.data.stores || [])[0] || {}).id;
  r = await api('/api/admin/stores', { method: 'POST', body: JSON.stringify({ name: '台账B店' }) });
  const storeB = r.data.store && r.data.store.id;
  r = await api('/api/admin/stores', { method: 'POST', body: JSON.stringify({ name: '台账C店' }) });
  const storeC = r.data.store && r.data.store.id;
  ok('门店就绪（主/B/C）', !!mainStore && !!storeB && !!storeC, { mainStore, storeB, storeC });

  // ── 用户（先注册，避免取票时临时开启邮件服务干扰注册链路） ──
  const RUN = String(Date.now()).slice(-7);
  const ph = n => '1' + String(Number(String(Date.now()).slice(-9)) + n).padStart(10, '0');
  const A = await reg('台账甲' + RUN, ph(1), 'ledgerA' + RUN + '@test.local');
  const B = await reg('核销乙' + RUN, ph(2), 'ledgerB' + RUN + '@test.local');
  const C = await reg('丙' + RUN, ph(3), 'ledgerC' + RUN + '@test.local');
  ok('用户注册就绪', !!A.token && !!B.token && !!C.token, { a: A.res.data, b: B.res.data, c: C.res.data });

  // ═══════════ 1. 台账字段（门店资产） ═══════════
  r = await api('/api/admin/recharge', { method: 'POST', body: JSON.stringify({ userId: A.id, amount: 100, storeId: storeB, note: '台账充值' }) });
  ok('B店充值 100', r.status === 200, r.data);
  r = await api('/api/asset/records?token=' + A.token);
  let rec = (r.data.list || [])[0] || {};
  ok('台账可读', r.status === 200 && (r.data.list || []).length >= 1, r.data);
  ok('台账 assetType = 门店余额', rec.assetType === 'STORE_BALANCE', rec);
  ok('台账 assetTypeCode = 1', Number(rec.assetTypeCode) === 1, rec.assetTypeCode);
  ok('台账 bizType = recharge', rec.bizType === 'recharge', rec.bizType);
  ok('台账 changeAmount = 100', Number(rec.changeAmount) === 100, rec.changeAmount);
  ok('台账 before/after = 0/100', Number(rec.beforeAmount) === 0 && Number(rec.afterAmount) === 100, rec);
  ok('门店资产台账带 storeId', rec.storeId === storeB, rec.storeId);
  ok('台账只读（无用户端删除接口）', (await api('/api/asset/records/delete', { method: 'POST', body: '{}' })).status === 404);

  // ═══════════ 2. 全局资产 storeId = null ═══════════
  await api('/api/admin/issue-ticket', { method: 'POST', body: JSON.stringify({ userId: B.id, count: 2, kind: 'week' }) });
  await api('/api/admin/issue-ticket', { method: 'POST', body: JSON.stringify({ userId: B.id, count: 1, kind: 'monthly' }) });
  r = await api('/api/asset/records?token=' + B.token + '&assetType=3');
  const wk = (r.data.list || [])[0] || {};
  ok('周票台账 code = 3', Number(wk.assetTypeCode) === 3, wk);
  ok('全局资产台账 storeId 为 null', wk.storeId === null, wk.storeId);
  ok('周票台账 bizType = manual', wk.bizType === 'manual', wk.bizType);
  ok('周票台账 +2', Number(wk.changeAmount) === 2 && Number(wk.afterAmount) === 2, wk);

  // ═══════════ 3. 统一调账（门禁 / 备注 / 幂等 / 双日志） ═══════════
  const SUPER_EMAIL = 'ledger-super-' + Math.random().toString(36).slice(2, 8) + '@test.local';
  const { obtainSuperTicket } = require('./lib-super-auth');
  const adjBody = (extra) => JSON.stringify(Object.assign({ userId: A.id, storeId: storeB, assetType: 2, changeAmount: 5, remark: '活动补发', bizId: 'ADJ-' + T() }, extra || {}));

  r = await api('/api/admin/asset/adjust', { method: 'POST', body: adjBody() });
  ok('无票据调账被拒（needSuperAuth）', r.status === 403 && r.data.needSuperAuth === true, r.data);

  let ticket1 = await obtainSuperTicket(BASE, ADMIN_TOKEN, { email: SUPER_EMAIL });
  r = await api('/api/admin/asset/adjust', { method: 'POST', body: adjBody({ remark: '' }) }, { 'x-super-ticket': ticket1 });
  ok('备注必填（缺备注 400）', r.status === 400, r.data);

  let ticket2 = await obtainSuperTicket(BASE, ADMIN_TOKEN, { email: SUPER_EMAIL });
  const adjBizId = 'ADJ-IDEM-' + T();
  r = await api('/api/admin/asset/adjust', { method: 'POST', body: JSON.stringify({ userId: A.id, storeId: storeB, assetType: 2, changeAmount: 5, remark: '活动补发', bizId: adjBizId }) }, { 'x-super-ticket': ticket2 });
  ok('票据 + 备注齐全 → 调账成功', r.status === 200 && !r.data.duplicate, r.data);
  const afterAdj = (r.data.user.storeAssetList || []).find(s => s.storeId === storeB) || {};
  ok('调账后门店门票 = 5', Number(afterAdj.ticket) === 5, afterAdj);

  let ticket3 = await obtainSuperTicket(BASE, ADMIN_TOKEN, { email: SUPER_EMAIL });
  r = await api('/api/admin/asset/adjust', { method: 'POST', body: JSON.stringify({ userId: A.id, storeId: storeB, assetType: 2, changeAmount: 5, remark: '活动补发', bizId: adjBizId }) }, { 'x-super-ticket': ticket3 });
  ok('同 bizId 幂等（重复入账被拦）', r.status === 200 && r.data.duplicate === true, r.data);
  r = await api('/api/me?token=' + A.token);
  const adjTicket = ((r.data.user.storeAssetList || []).find(s => s.storeId === storeB) || {}).ticket;
  ok('幂等后资产未二次增加（仍 5）', Number(adjTicket) === 5, adjTicket);

  r = await api('/api/asset/records?token=' + A.token + '&assetType=2');
  const man = (r.data.list || [])[0] || {};
  ok('调账入台账 bizType = manual', man.bizType === 'manual', man.bizType);
  ok('调账入台账 bizId 可追溯', man.bizId === adjBizId, man.bizId);
  r = await api('/api/admin/operation-logs?action=manual_adjust_asset');
  ok('调账写审计操作日志（双日志）', (r.data.logs || r.data.list || []).length >= 1, r.data);
  r = await api('/api/admin/asset/adjust', { method: 'POST', body: JSON.stringify({ userId: A.id, assetType: 4, changeAmount: 0, remark: '零值', bizId: 'Z-' + T() }) });
  ok('变动为 0 被拒', r.status === 400, r.data);

  // ═══════════ 4. 消费核销：固定优先级 + 跨店隔离 + 幂等 ═══════════
  await api('/api/admin/recharge', { method: 'POST', body: JSON.stringify({ userId: B.id, amount: 100, storeId: storeB }) });
  await api('/api/admin/issue-ticket', { method: 'POST', body: JSON.stringify({ userId: B.id, count: 3, kind: 'ticket', storeId: storeB }) });
  await api('/api/admin/recharge', { method: 'POST', body: JSON.stringify({ userId: B.id, amount: 50, storeId: mainStore }) }); // 干扰项：主店余额不得被动用
  r = await api('/api/admin/invitation-issue', { method: 'POST', body: JSON.stringify({ userId: B.id, tournamentId: 'inv_t_' + T(), tname: '核销邀请赛' }) });
  ok('发邀请函成功（全局资产）', r.status === 200, r.data);

  // 前台 POS 核销：管理员身份（x-admin-token）指定 userId
  const consume = (count, bizNo, extra) => api('/api/consume/verify', {
    method: 'POST',
    body: JSON.stringify(Object.assign({ userId: B.id, storeId: storeB, consumeCount: count, bizNo, consumeRemark: '前台核销' }, extra || {})),
  }, { 'x-admin-token': ADMIN_TOKEN });
  r = await consume(102, 'CN-1-' + T());
  let detail = r.data.consumeDetail || [];
  // 核销优先级（设计文档 §核销优先级）：邀请函 → 周票 → 月票 → 门店门票 → 门店余额
  // B 当时持有：邀请函 1、周票 2、月票 1、门店门票 3、门店余额 100
  ok('核销 102：全局通用票优先、门店资产兜底（5 段扣减）', r.status === 200
    && detail.length === 5
    && Number(detail[0].assetTypeCode) === 5 && Number(detail[0].usedNum) === 1
    && Number(detail[1].assetTypeCode) === 3 && Number(detail[1].usedNum) === 2
    && Number(detail[2].assetTypeCode) === 4 && Number(detail[2].usedNum) === 1
    && Number(detail[3].assetTypeCode) === 2 && Number(detail[3].usedNum) === 3
    && Number(detail[4].assetTypeCode) === 1 && Number(detail[4].usedNum) === 95, r.data);
  ok('核销后门店门票 = 0、余额 = 5', Number(r.data.remainStoreTicket) === 0 && Number(r.data.remainStoreBalance) === 5, r.data);

  r = await consume(1, 'CN-2-' + T());
  detail = r.data.consumeDetail || [];
  ok('通用票与门店门票用尽 → 扣门店余额（code 1）', r.status === 200 && Number(detail[0].assetTypeCode) === 1 && Number(detail[0].usedNum) === 1, r.data);

  r = await consume(3, 'CN-4-' + T());
  detail = r.data.consumeDetail || [];
  ok('门店余额兜底（一次扣 3）', r.status === 200
    && detail.length === 1 && Number(detail[0].assetTypeCode) === 1 && Number(detail[0].usedNum) === 3, r.data);

  r = await consume(1, 'CN-5-' + T());
  ok('门店余额剩 1 时仍可核销（→ 0）', r.status === 200 && Number(r.data.remainStoreBalance) === 0, r.data);

  r = await consume(1, 'CN-6-' + T());
  ok('资产耗尽后核销被拒（400）', r.status === 400, r.data);

  const dupNo = 'CN-DUP-' + T();
  await api('/api/admin/issue-ticket', { method: 'POST', body: JSON.stringify({ userId: B.id, count: 2, kind: 'ticket', storeId: storeB }) });
  r = await consume(1, dupNo);
  ok('核销成功（幂等基线）', r.status === 200, r.data);
  r = await consume(1, dupNo);
  ok('同 bizNo 重复核销被拒（409 幂等）', r.status === 409 && r.data.duplicate === true, r.data);

  r = await api('/api/me?token=' + B.token);
  const mB = ((r.data.user.storeAssetList || []).find(s => s.storeId === mainStore) || {});
  ok('跨店隔离：主店余额未被动用（仍 50）', Number(mB.balance) === 50, mB);

  // 用户自助核销（user_id 只从 token 解析，不接收前端 userId）
  await api('/api/admin/issue-ticket', { method: 'POST', body: JSON.stringify({ userId: B.id, count: 1, kind: 'ticket', storeId: storeB }) });
  r = await api('/api/consume/verify', { method: 'POST', body: JSON.stringify({ token: B.token, storeId: storeB, consumeCount: 1, bizNo: 'CN-SELF-' + T(), userId: C.id }) });
  ok('用户自助核销只扣自己资产（userId 入参被忽略）', r.status === 200, r.data);
  r = await api('/api/me?token=' + C.token);
  ok('他人资产未被触碰', Number(r.data.user.tickets || 0) === 0, r.data.user.tickets);

  // ═══════════ 5. 分店管理员行级权限 ═══════════
  await api('/api/admin/recharge', { method: 'POST', body: JSON.stringify({ userId: C.id, amount: 30, storeId: storeC }) });
  const { superTicketHeaders } = require('./lib-super-auth');
  const sh = await superTicketHeaders(BASE, ADMIN_TOKEN, { email: SUPER_EMAIL });
  r = await api('/api/admin/add', { method: 'POST', body: JSON.stringify({ username: 'ledgerstore' + RUN, password: 'pass123456', role: 'storeadmin', storeIds: [storeB] }) }, sh);
  ok('新增门店管理员（绑定 B 店）', r.status === 200 && r.data.admin && r.data.admin.role === 'storeadmin', r.data);
  const saveAdmin = ADMIN_TOKEN;
  r = await api('/api/admin/login', { method: 'POST', body: JSON.stringify({ username: 'ledgerstore' + RUN, password: 'pass123456' }) });
  ADMIN_TOKEN = r.data.token;
  ok('门店管理员登录', !!ADMIN_TOKEN && Array.isArray(r.data.storeIds) && r.data.storeIds.indexOf(storeB) >= 0, r.data);

  r = await api('/api/admin/asset/records?pageSize=200');
  const rows = r.data.list || [];
  const leaked = rows.filter(x => x.storeId && x.storeId !== storeB);
  ok('门店管理员看不到别店隔离流水', leaked.length === 0, leaked.slice(0, 3));
  ok('门店管理员可见全局资产流水（storeId=null）', rows.some(x => x.storeId === null), rows.length);
  ok('流水汇总可见（营收口径）', !!r.data.summary && typeof r.data.summary.inflow === 'number', r.data.summary);

  r = await api('/api/admin/asset/adjust', { method: 'POST', body: JSON.stringify({ userId: C.id, storeId: storeC, assetType: 2, changeAmount: 1, remark: '越权测试' }) });
  ok('门店管理员越权调别店资产被拒', r.status === 403 || r.status === 400, r.data);
  r = await api('/api/admin/asset/reconcile');
  ok('门店管理员对账仅覆盖本店+全局', r.status === 200 && (r.data.rows || []).every(x => !x.storeId || x.storeId === storeB), { n: (r.data.rows || []).length });
  ADMIN_TOKEN = saveAdmin;

  // ═══════════ 6. 对账一致性 + 用户流水隔离 ═══════════
  r = await api('/api/admin/asset/reconcile?userId=' + encodeURIComponent(B.id));
  ok('对账接口可读', r.status === 200 && Number(r.data.checked) > 0, r.data);
  ok('台账与快照一致（无异常项）', Number(r.data.suspectCount) === 0, r.data.suspects && r.data.suspects.slice(0, 3));

  r = await api('/api/asset/records?token=' + C.token);
  const cRows = r.data.list || [];
  ok('用户只能看到本人流水', cRows.every(x => x.userId === C.id), cRows.slice(0, 2));
  r = await api('/api/asset/records?token=' + B.token + '&storeId=' + storeB);
  ok('个人流水支持按门店筛选', (r.data.list || []).every(x => x.storeId === storeB), (r.data.list || []).length);
  r = await api('/api/asset/records');
  ok('未登录查流水被拒（401）', r.status === 401, r.data);

  console.log('\n结果: ' + passed + ' 通过, ' + failed + ' 失败');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
