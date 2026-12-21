/**
 * 验证：需求文档「关键接口清单」命名对照层（1:1 对齐）
 * 运行: node tests/verify-asset-api-spec.js （需先启动服务器，读 API_BASE）
 *
 * 覆盖清单中的 12 个接口：
 *  用户端  GET /api/user/asset/getAsset · GET /api/user/asset/recordList
 *          POST /api/user/recharge/storeRecharge · POST /api/user/consume/verify
 *  内部    POST /api/internal/asset/eventRewardTicket（密钥鉴权 + eventId 幂等）
 *  后台    GET /api/admin/asset/userStoreAsset · POST /api/admin/asset/manualAdjust
 *          GET /api/admin/asset/adminRecordList · GET /api/admin/report/storeFinanceReport
 *          POST /api/admin/report/exportStoreFinance（+ 任务状态 / 下载）
 *          GET /api/admin/log/operationLogList · GET /api/admin/store/myStoreList
 * 约定：清单接口统一返回 { code, msg, data }；user_id 只从 token 解析；
 *      后台查询接口不接受 storeId 做过滤（由服务端按管理员身份注入）。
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
  r = await api('/api/admin/stores', { method: 'POST', body: JSON.stringify({ name: '清单B店' }) });
  const storeB = r.data.store && r.data.store.id;
  r = await api('/api/admin/stores', { method: 'POST', body: JSON.stringify({ name: '清单C店' }) });
  const storeC = r.data.store && r.data.store.id;
  ok('门店就绪', !!mainStore && !!storeB && !!storeC, { mainStore, storeB, storeC });

  const RUN = String(T()).slice(-7);
  const ph = n => '1' + String(Number(String(T()).slice(-9)) + n).padStart(10, '0');
  const reg = async (nick, e) => {
    const res = await api('/api/register', { method: 'POST', body: JSON.stringify({ nickname: nick + RUN, phone: ph(e), password: 'abc123', email: 'spec' + e + RUN + '@test.local' }) });
    return { token: res.data.token, id: res.data.user && res.data.user.id, res };
  };
  const A = await reg('清单甲', 1);
  const B = await reg('清单乙', 2);
  ok('用户注册就绪', !!A.token && !!B.token, { a: A.res.data, b: B.res.data });
  // 开启充值功能（功能开关默认关闭；「关闭 → 开启」免二次验证）
  r = await api('/api/admin/recharge-config', { method: 'POST', body: JSON.stringify({ enabled: true, minAmount: 1, maxAmount: 20000 }) });
  ok('开启充值功能', r.status === 200, r.data);

  // ── 造数据：B 店充值 / 发门票（台账） ──
  await api('/api/admin/recharge', { method: 'POST', body: JSON.stringify({ userId: A.id, amount: 100, storeId: storeB }) });
  await api('/api/admin/issue-ticket', { method: 'POST', body: JSON.stringify({ userId: A.id, count: 3, kind: 'ticket', storeId: storeB }) });
  await api('/api/admin/issue-ticket', { method: 'POST', body: JSON.stringify({ userId: A.id, count: 2, kind: 'week' }) });

  // ═══ 1) GET /api/user/asset/getAsset ═══
  r = await api('/api/user/asset/getAsset?token=' + A.token + '&storeId=' + storeB);
  ok('getAsset 返回 {code,msg,data}', r.status === 200 && r.data.code === 200 && r.data.msg === 'success' && !!r.data.data, r.data);
  ok('getAsset 门店余额/门票正确', Number(r.data.data.storeBalance) === 100 && Number(r.data.data.storeTicket) === 3, r.data.data);
  ok('getAsset 全局周票不随门店变化', Number(r.data.data.weekTicket) === 2, r.data.data);
  r = await api('/api/user/asset/getAsset?storeId=' + storeB);
  ok('getAsset 未登录 401', r.status === 401, r.data);
  r = await api('/api/user/asset/getAsset?token=' + A.token);
  ok('getAsset 缺 storeId 回落主店', r.status === 200 && r.data.data.storeId === mainStore, r.data.data);

  // ═══ 2) GET /api/user/asset/recordList ═══
  r = await api('/api/user/asset/recordList?token=' + A.token);
  const rec = (r.data.data && r.data.data.list || [])[0] || {};
  ok('recordList 分页结构', r.status === 200 && typeof r.data.data.total === 'number' && Array.isArray(r.data.data.list), r.data.data && r.data.data.total);
  ok('recordList assetType 为数字枚举', typeof rec.assetType === 'number' && rec.assetType >= 1 && rec.assetType <= 6, rec.assetType);
  ok('recordList 含 before/after/bizType', typeof rec.beforeAmount === 'number' && typeof rec.afterAmount === 'number' && !!rec.bizType, rec);
  r = await api('/api/user/asset/recordList?token=' + A.token + '&storeId=' + storeB);
  ok('recordList 可按门店筛选（只返回该店）', (r.data.data.list || []).every(x => x.storeId === storeB), (r.data.data.list || []).length);
  r = await api('/api/user/asset/recordList?storeId=' + storeB);
  ok('recordList 未登录 401', r.status === 401, r.data);
  r = await api('/api/user/asset/recordList?token=' + A.token + '&pageSize=999');
  ok('recordList 强制 pageSize 上限', r.status === 200 && r.data.data.pageSize <= 100, r.data.data && r.data.data.pageSize);

  // ═══ 3) POST /api/user/recharge/storeRecharge（outTradeNo 幂等） ═══
  const outNo = 'OTN-' + T();
  r = await api('/api/user/recharge/storeRecharge', { method: 'POST', body: JSON.stringify({ token: A.token, storeId: storeB, rechargeAmount: 50, channel: 'wechat', outTradeNo: outNo }) });
  const firstOrderId = r.data.data && r.data.data.orderId;
  ok('storeRecharge 下单成功', r.status === 200 && r.data.code === 200 && !!firstOrderId && r.data.data.status === 'WAIT_PAY', r.data);
  r = await api('/api/user/recharge/storeRecharge', { method: 'POST', body: JSON.stringify({ token: A.token, storeId: storeB, rechargeAmount: 50, channel: 'wechat', outTradeNo: outNo }) });
  ok('同 outTradeNo 幂等（不重复下单）', r.status === 200 && r.data.data.duplicate === true && r.data.data.orderId === firstOrderId, r.data.data);
  r = await api('/api/user/recharge/storeRecharge', { method: 'POST', body: JSON.stringify({ token: A.token, storeId: storeB, rechargeAmount: -1, channel: 'wechat' }) });
  ok('负数/超范围充值被拒', r.status === 400, r.data);
  r = await api('/api/user/recharge/storeRecharge', { method: 'POST', body: JSON.stringify({ storeId: storeB, rechargeAmount: 10, channel: 'wechat' }) });
  ok('storeRecharge 未登录 401', r.status === 401, r.data);

  // ═══ 4) POST /api/user/consume/verify（与 /api/consume/verify 同一实现） ═══
  // 核销优先级（设计文档 §核销优先级）：邀请函 → 周票 → 月票 → 门店门票 → 门店余额
  // A 当时持有：周票 2（全局）、门店门票 3、门店余额 100
  r = await api('/api/user/consume/verify', { method: 'POST', body: JSON.stringify({ token: A.token, storeId: storeB, consumeCount: 5, bizNo: 'SP-CN1-' + T() }) });
  ok('用户端核销成功（固定优先级）', r.status === 200 && r.data.code === 200 && r.data.data.success === true, r.data);
  ok('核销明细 assetType 为数字', (r.data.data.consumeDetail || []).every(d => typeof d.assetType === 'number'), r.data.data.consumeDetail);
  ok('全局优先：先扣周票（code 3，2 张）再扣门店门票（code 2，3 张），门店余额未被动用',
    Number((r.data.data.consumeDetail[0] || {}).assetType) === 3 && Number((r.data.data.consumeDetail[0] || {}).usedNum) === 2
    && Number((r.data.data.consumeDetail[1] || {}).assetType) === 2 && Number((r.data.data.consumeDetail[1] || {}).usedNum) === 3
    && Number(r.data.data.remainStoreBalance) === 100, r.data.data.consumeDetail);
  r = await api('/api/user/consume/verify', { method: 'POST', body: JSON.stringify({ token: A.token, storeId: storeB, consumeCount: 1, bizNo: 'SP-CN2-' + T() }) });
  const afterConsume = r.data.data.remainStoreBalance;
  ok('全局票用尽 → 兜底扣门店余额（100→99）', Number(afterConsume) === 99, afterConsume);
  // 余额兑换门票记入「购买门票」（在主店做，避免影响 B 店数字）→ 用于校验报表「售卖」口径
  await api('/api/admin/recharge', { method: 'POST', body: JSON.stringify({ userId: A.id, amount: 100, storeId: mainStore }) });
  r = await api('/api/exchange-ticket', { method: 'POST', body: JSON.stringify({ token: A.token, count: 1, storeId: mainStore }) });
  ok('余额兑换门票成功（计入购买门票）', r.status === 200, r.data);

  // ═══ 5) POST /api/internal/asset/eventRewardTicket（幂等 + 门店归属） ═══
  const eventId = 'EV-' + T();
  const beforeB = (await api('/api/user/asset/getAsset?token=' + B.token + '&storeId=' + storeB)).data.data.storeTicket;
  r = await api('/api/internal/asset/eventRewardTicket', { method: 'POST', body: JSON.stringify({ eventId, storeId: storeB, userIdList: [B.id, B.id], rewardTicketNum: 5, remark: '赛事奖励圈门票' }) });
  ok('内部奖励发放成功（userId 去重）', r.status === 200 && r.data.code === 200 && r.data.data.success === true && r.data.data.successCount === 1, r.data);
  const afterReward = (await api('/api/user/asset/getAsset?token=' + B.token + '&storeId=' + storeB)).data.data.storeTicket;
  ok('奖励门票 +5', Number(afterReward) === Number(beforeB) + 5, { beforeB, afterReward });
  r = await api('/api/internal/asset/eventRewardTicket', { method: 'POST', body: JSON.stringify({ eventId, storeId: storeB, userIdList: [B.id], rewardTicketNum: 5 }) });
  const afterAgain = (await api('/api/user/asset/getAsset?token=' + B.token + '&storeId=' + storeB)).data.data.storeTicket;
  ok('同 eventId 重复发放被幂等拦截（资产不变）', r.status === 200 && Number(afterAgain) === Number(afterReward), { afterAgain });
  r = await api('/api/internal/asset/eventRewardTicket', { method: 'POST', body: JSON.stringify({ eventId: 'EV-X-' + T(), storeId: storeB, userIdList: [], rewardTicketNum: 1 }) });
  ok('获奖用户为空被拒', r.status === 400, r.data);
  r = await api('/api/internal/asset/eventRewardTicket', { method: 'POST', body: JSON.stringify({ eventId: 'EV-Y-' + T(), storeId: 'no_such_store', userIdList: [B.id], rewardTicketNum: 1 }) });
  ok('赛事举办门店无效被拒', r.status === 400, r.data);

  // ═══ 6) GET /api/admin/asset/userStoreAsset ═══
  r = await api('/api/admin/asset/userStoreAsset?userId=' + A.id + '&storeId=' + storeB);
  ok('userStoreAsset 可读（含门店名）', r.status === 200 && r.data.code === 200 && r.data.data.storeId === storeB && !!r.data.data.storeName, r.data.data);
  ok('userStoreAsset 同时给全局资产', typeof r.data.data.weekTicket === 'number' && typeof r.data.data.monthTicket === 'number', r.data.data);
  r = await api('/api/admin/asset/userStoreAsset?userId=' + A.id);
  ok('userStoreAsset 缺 storeId 被拒', r.status === 400, r.data);

  // ═══ 7) POST /api/admin/asset/manualAdjust（清单命名，超管票据 + 幂等 + 双日志） ═══
  const { obtainSuperTicket, superTicketHeaders } = require('./lib-super-auth');
  const SUPER_EMAIL = 'spec-super-' + Math.random().toString(36).slice(2, 8) + '@test.local';
  const adjBiz = 'MADJ-' + T();
  r = await api('/api/admin/asset/manualAdjust', { method: 'POST', body: JSON.stringify({ userId: A.id, storeId: storeB, assetType: 2, changeAmount: 4, remark: '清单调账' }) });
  ok('manualAdjust 无票据被拒（needSuperAuth）', r.status === 403 && r.data.needSuperAuth === true, r.data);
  let tk = await obtainSuperTicket(BASE, ADMIN_TOKEN, { email: SUPER_EMAIL });
  r = await api('/api/admin/asset/manualAdjust', { method: 'POST', body: JSON.stringify({ userId: A.id, storeId: storeB, assetType: 2, changeAmount: 4, remark: '清单调账', bizId: adjBiz }) }, { 'x-super-ticket': tk });
  ok('manualAdjust 成功并返回 recordId', r.status === 200 && r.data.success === true && !!r.data.recordId, { recordId: r.data.recordId });
  tk = await obtainSuperTicket(BASE, ADMIN_TOKEN, { email: SUPER_EMAIL });
  r = await api('/api/admin/asset/manualAdjust', { method: 'POST', body: JSON.stringify({ userId: A.id, storeId: storeB, assetType: 2, changeAmount: 4, remark: '清单调账', bizId: adjBiz }) }, { 'x-super-ticket': tk });
  ok('manualAdjust 同 bizId 幂等', r.status === 200 && r.data.duplicate === true, r.data);

  // ═══ 8) GET /api/admin/asset/adminRecordList ═══
  r = await api('/api/admin/asset/adminRecordList?pageSize=200');
  const arows = r.data.data.list || [];
  ok('adminRecordList 可读', r.status === 200 && r.data.code === 200 && Array.isArray(arows), r.data.data && r.data.data.total);
  ok('adminRecordList assetType 为数字', arows.every(x => typeof x.assetType === 'number'), arows[0] && arows[0].assetType);
  ok('adminRecordList 全局资产 storeId 为 null', arows.some(x => x.storeId === null), arows.length);
  r = await api('/api/admin/asset/adminRecordList?bizType=event_reward');
  ok('adminRecordList 可按 bizType 筛选', r.status === 200 && (r.data.data.list || []).every(x => x.bizType === 'event_reward'), r.data.data && r.data.data.total);

  // ═══ 9) GET /api/admin/report/storeFinanceReport（以台账为准） ═══
  r = await api('/api/admin/report/storeFinanceReport?storeId=' + storeB);
  const rep = r.data.data || {};
  ok('storeFinanceReport 可读', r.status === 200 && rep.storeId === storeB, r.data.data);
  ok('报表-门店余额充值 = 100（台账）', Number(rep.rechargeTotal) === 100, rep.rechargeTotal);
  ok('报表-门店门票售卖单列（不含后台发放）= 0', Number(rep.sellStoreTicketTotal) === 0, rep.sellStoreTicketTotal);
  ok('报表-后台/活动发放门票 = 7（发票 3 + 调账 4）', Number(rep.grantStoreTicketTotal) === 7, rep.grantStoreTicketTotal);
  ok('报表-赛事奖励门票 = 5', Number(rep.eventRewardTicketTotal) === 5, rep.eventRewardTicketTotal);
  ok('报表-门店余额核销 = 1', Number(rep.consumeStoreBalanceTotal) === 1, rep.consumeStoreBalanceTotal);
  ok('报表-门店门票核销 = 3（全局用尽后兜底）', Number(rep.consumeStoreTicketTotal) === 3, rep.consumeStoreTicketTotal);
  ok('报表-本店核销周票 = 2（全局优先）', Number(rep.consumeWeekTicketTotal) === 2, rep.consumeWeekTicketTotal);
  ok('报表-全部门店汇总（不传 storeId）', (await api('/api/admin/report/storeFinanceReport')).data.data.stores.length >= 3, null);
  const allRep = (await api('/api/admin/report/storeFinanceReport')).data.data.stores;
  const mainRep = allRep.find(x => x.storeId === mainStore) || {};
  ok('报表-售卖口径只计购买门票（主店兑换 1 张 = 1）', Number(mainRep.sellStoreTicketTotal) === 1, mainRep);

  // ═══ 10) POST /api/admin/report/exportStoreFinance + 任务状态 + 下载 ═══
  r = await api('/api/admin/report/exportStoreFinance', { method: 'POST', body: JSON.stringify({ storeId: storeB }) });
  const taskId = r.data.data && r.data.data.taskId;
  ok('导出返回 taskId + PROCESSING', r.status === 200 && !!taskId && r.data.data.status === 'PROCESSING', r.data.data);
  r = await api('/api/admin/report/exportTask?taskId=' + encodeURIComponent(taskId));
  ok('任务状态可轮询（DONE + 下载链接）', r.status === 200 && r.data.data.status === 'DONE' && !!r.data.data.downloadUrl, r.data.data);
  const dl = await fetch(BASE + r.data.data.downloadUrl, { headers: { 'x-admin-token': ADMIN_TOKEN } });
  const csv = await dl.text();
  ok('报表可下载且为 CSV（含表头）', dl.status === 200 && csv.indexOf('门店余额充值') >= 0, dl.status);
  r = await api('/api/admin/report/exportTask?taskId=no_such_task');
  ok('未知任务 404', r.status === 404, r.data);

  // ═══ 11) 分店管理员：行权限（myStoreList / operationLogList / 报表 / 流水） ═══
  const sh = await superTicketHeaders(BASE, ADMIN_TOKEN, { email: SUPER_EMAIL });
  r = await api('/api/admin/add', { method: 'POST', body: JSON.stringify({ username: 'specstore' + RUN, password: 'pass123456', role: 'storeadmin', storeIds: [storeB] }) }, sh);
  ok('新增门店管理员（绑定 B 店）', r.status === 200, r.data);
  await api('/api/admin/recharge', { method: 'POST', body: JSON.stringify({ userId: B.id, amount: 20, storeId: storeC }) });
  const saveAdmin = ADMIN_TOKEN;
  r = await api('/api/admin/login', { method: 'POST', body: JSON.stringify({ username: 'specstore' + RUN, password: 'pass123456' }) });
  ADMIN_TOKEN = r.data.token;
  ok('门店管理员登录', !!ADMIN_TOKEN, r.data);

  r = await api('/api/admin/store/myStoreList');
  const ms = r.data.data || [];
  ok('myStoreList 只返回有权限门店', r.status === 200 && ms.length === 1 && ms[0].storeId === storeB, ms);

  r = await api('/api/admin/asset/adminRecordList?pageSize=200');
  const srows = r.data.data.list || [];
  ok('店长流水仅本店 + 全局（不泄露别店）', srows.every(x => !x.storeId || x.storeId === storeB), srows.filter(x => x.storeId && x.storeId !== storeB).slice(0, 2));
  r = await api('/api/admin/asset/userStoreAsset?userId=' + B.id + '&storeId=' + storeB);
  ok('店长可查本店用户资产', r.status === 200 && r.data.data.storeId === storeB, r.data.data);
  r = await api('/api/admin/asset/userStoreAsset?userId=' + B.id + '&storeId=' + storeC);
  ok('店长越权查别店资产被拒', r.status === 403, r.data);
  r = await api('/api/admin/report/storeFinanceReport?storeId=' + storeC);
  ok('店长报表强制本店（忽略传入 storeId）', r.status === 200 && r.data.data.storeId === storeB, r.data.data && r.data.data.storeId);
  const storeAdminName = 'specstore' + RUN;
  r = await api('/api/admin/log/operationLogList');
  const sLogs = r.data.data.list || [];
  ok('店长操作日志 scope=self 且仅本人', r.status === 200 && r.data.data.scope === 'self'
    && sLogs.length >= 1 && sLogs.every(x => x.adminName === storeAdminName), { scope: r.data.data && r.data.data.scope, n: sLogs.length, names: sLogs.slice(0, 3).map(x => x.adminName) });
  ADMIN_TOKEN = saveAdmin;
  r = await api('/api/admin/log/operationLogList?operationType=manual_adjust_asset');
  ok('超管操作日志 scope=all 且可按类型筛选', r.status === 200 && r.data.data.scope === 'all'
    && (r.data.data.list || []).every(x => x.operationType === 'manual_adjust_asset'), r.data.data && r.data.data.scope);

  console.log('\n结果: ' + passed + ' 通过, ' + failed + ' 失败');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
