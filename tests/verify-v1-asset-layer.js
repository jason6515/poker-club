/**
 * 验证：/api/v1/asset 适配层（OpenAPI 3.0 对外契约）
 * 自包含：拉起一个全新 DATA_DIR 的服务器实例，跑完所有 v1 端点后退出。
 * 运行: node tests/verify-v1-asset-layer.js [port]
 *
 * 覆盖：
 *  - 鉴权：Authorization: Bearer {token}（用户端 user token / 后台 admin token）
 *  - 门店作用域：X-Shop-Id（店长强制落本店，超管可指定）
 *  - 幂等：bizNo（充值 outTradeNo / 调账 bizId / 赛事奖励 eventId / 消费 bizNo）
 *  - 统一响应：{ code, msg, data, requestId }
 *  - 8 个端点：user/asset/query · user/recharge · admin/consume/check ·
 *              admin/asset/adjust · admin/match/rewardTicket · admin/flow/page ·
 *              admin/report/shop/day · admin/sysOperateLog/page
 * 说明：消费核销优先级沿用系统既有实现（门店余额 → 门店门票 → 周票 → 月票 → 邀请函），
 *       与文档「全局优先」口径的差异属于独立决策项；本测试只验证适配层正确复用既有逻辑。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.argv[2] || 19237);
const BASE = 'http://127.0.0.1:' + PORT;
process.env.POKER_API_KEY_DISABLED = '1';
process.env.POKER_CONFIG_AUTH_DISABLED = '1';

let passed = 0, failed = 0;
function ok(name, cond, detail) {
  if (cond) { passed++; console.log('  PASS  ' + name); }
  else { failed++; console.log('  FAIL  ' + name + (detail !== undefined ? '  -> ' + JSON.stringify(detail).slice(0, 500) : '')); }
}
function shapeV1(d) { // 统一响应体 {code,msg,data,requestId}
  return d && typeof d.code === 'number' && typeof d.msg === 'string' && 'data' in d && typeof d.requestId === 'string' && d.requestId.length > 0;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitHttp(url, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { const r = await fetch(url); if (r.ok || r.status === 401) return true; } catch (e) {}
    await sleep(400);
  }
  return false;
}
function killPort(port) {
  let out = '';
  try { out = execSync('netstat -ano', { encoding: 'latin1' }); } catch (e) { return; }
  out.split(/\r?\n/).filter(l => l.includes(':' + port) && /LISTENING/i.test(l))
    .forEach(l => { const p = l.trim().split(/\s+/).pop(); if (/^\d+$/.test(p)) { try { execSync('taskkill /F /PID ' + p, { stdio: 'ignore' }); } catch (e) {} } });
}
async function startServer(port) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-v1-'));
  const child = spawn(process.execPath, ['server/sync-server.js'], {
    cwd: ROOT, env: { ...process.env, DATA_DIR: dir, PORT: String(port) }, stdio: 'ignore',
  });
  const okReady = await waitHttp(BASE + '/api/admin/status', 25000);
  if (!okReady) { killPort(port); return null; }
  return child;
}

// v1 调用：Bearer 鉴权 + 可选额外头（x-shop-id / x-super-ticket）
// 同时注入 x-admin-token：v1 端点读 Authorization，而遗留 /api/admin/* 端点读 x-admin-token，
// 同一 admin token 两套都带，保证两种端点都能通过鉴权。
async function call(method, p, body, bearer, extra) {
  const headers = Object.assign({ 'Content-Type': 'application/json' }, extra || {});
  if (bearer) { headers['Authorization'] = 'Bearer ' + bearer; headers['x-admin-token'] = bearer; }
  const res = await fetch(BASE + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
  let d = {}; try { d = await res.json(); } catch (e) {}
  return { status: res.status, data: d };
}

(async () => {
  const child = await startServer(PORT);
  if (!child) { console.log('!! 服务器启动失败'); process.exit(1); }
  try {
    const { obtainSuperTicket } = require('./lib-super-auth');

    // ── 基础就绪：超管 + 门店 + 用户 + 充值开关 ──
    let r = await call('GET', '/api/admin/status');
    if (r.data.configured) r = await call('POST', '/api/admin/login', { username: 'admin', password: 'admin123' });
    else r = await call('POST', '/api/admin/setup', { username: 'admin', password: 'admin123' });
    const ADMIN = r.data.token;
    ok('v1-基础: 管理员就绪', !!ADMIN, r.data);

    r = await call('GET', '/api/admin/stores', null, ADMIN);
    const mainStore = ((r.data.stores || []).find(s => s.isMain) || (r.data.stores || [])[0] || {}).id;
    r = await call('POST', '/api/admin/stores', { name: 'v1店B' }, ADMIN);
    const storeB = r.data.store && r.data.store.id;
    ok('v1-基础: 门店就绪', !!mainStore && !!storeB, { mainStore, storeB });

    const RUN = String(Date.now()).slice(-7);
    const ph = n => '1' + String(Date.now() + n).slice(-10);
    const reg = async (nick, e) => {
      const res = await call('POST', '/api/register', { nickname: nick + RUN, phone: ph(e), password: 'abc123', email: 'v1' + e + RUN + '@test.local' });
      return { token: res.data.token, id: res.data.user && res.data.user.id };
    };
    const A = await reg('v1甲', 1);
    const B = await reg('v1乙', 2);
    ok('v1-基础: 用户注册就绪', !!A.token && !!B.token, { a: !!A.token, b: !!B.token });

    r = await call('POST', '/api/admin/recharge-config', { enabled: true, minAmount: 1, maxAmount: 20000 }, ADMIN);
    ok('v1-基础: 开启充值', r.status === 200, r.data);
    // 给 A 在 B 店充 100 元余额（admin 直充，真实入账；v1 user/recharge 仅生成待支付订单，不在此入账）
    r = await call('POST', '/api/admin/recharge', { userId: A.id, amount: 100, storeId: storeB }, ADMIN);
    ok('v1-基础: 给 A 在 B 店充值 100 元', r.status === 200, r.data);

    // ═══ 1) GET /api/v1/asset/user/asset/query ═══
    r = await call('GET', '/api/v1/asset/user/asset/query', null, A.token, { 'x-shop-id': storeB });
    ok('v1(1) query 成功且响应体含 requestId', r.status === 200 && shapeV1(r.data), r.data);
    ok('v1(1) query shopId 跟随 X-Shop-Id', r.status === 200 && r.data.data.shopId === storeB, r.data && r.data.data);
    ok('v1(1) query 字段齐全', r.status === 200 && typeof r.data.data.shopBalance === 'number' && typeof r.data.data.globalWeekPass === 'number' && typeof r.data.data.globalInvite === 'number', r.data && r.data.data);
    r = await call('GET', '/api/v1/asset/user/asset/query', null, null, { 'x-shop-id': storeB });
    ok('v1(1) query 缺 Bearer → 401', r.status === 401, r.data);
    r = await call('POST', '/api/v1/asset/user/asset/query', null, A.token, { 'x-shop-id': storeB });
    ok('v1(1) query 错误方法 → 405', r.status === 405, r.data);

    // ═══ 2) POST /api/v1/asset/user/recharge（bizNo 幂等） ═══
    const outNo = 'OTN-V1-' + Date.now();
    r = await call('POST', '/api/v1/asset/user/recharge', { shopId: storeB, amount: 100, channel: 'wechat', bizNo: outNo }, A.token);
    const firstOrder = r.data.data && r.data.data.orderId;
    ok('v1(2) recharge 下单成功', r.status === 200 && shapeV1(r.data) && !!firstOrder && r.data.data.status === 'WAIT_PAY', r.data);
    ok('v1(2) recharge 金额单位=元', r.status === 200 && Number(r.data.data.amount) === 100, r.data && r.data.data);
    r = await call('POST', '/api/v1/asset/user/recharge', { shopId: storeB, amount: 100, channel: 'wechat', bizNo: outNo }, A.token);
    ok('v1(2) recharge 同 bizNo 幂等', r.status === 200 && r.data.data.duplicate === true && r.data.data.orderId === firstOrder, r.data && r.data.data);
    r = await call('POST', '/api/v1/asset/user/recharge', { shopId: storeB, amount: -5 }, A.token);
    ok('v1(2) recharge 超范围金额被拒', r.status === 400, r.data);
    r = await call('POST', '/api/v1/asset/user/recharge', { shopId: storeB, amount: 10 }, null);
    ok('v1(2) recharge 缺 Bearer → 401', r.status === 401, r.data);

    // ═══ 3) POST /api/v1/asset/admin/consume/check（bizNo 幂等 + 门店优先扣减） ═══
    const cn = 'SP-V1-' + Date.now();
    r = await call('POST', '/api/v1/asset/admin/consume/check', { userId: A.id, consumeCount: 1, bizNo: cn, remark: 'v1核销' }, ADMIN, { 'x-shop-id': storeB });
    ok('v1(3) consume/check 成功', r.status === 200 && shapeV1(r.data) && r.data.data.success === true, r.data);
    ok('v1(3) consume/check 门店余额优先扣（100→99）', r.status === 200 && Number(r.data.data.remain.shopBalance) === 99, r.data && r.data.data && r.data.data.remain);
    ok('v1(3) consume/check 明细 assetType 为文档字符串枚举', r.status === 200 && (r.data.data.consumeDetail || []).every(d => typeof d.assetType === 'string'), r.data && r.data.data);
    r = await call('POST', '/api/v1/asset/admin/consume/check', { userId: A.id, consumeCount: 1, bizNo: cn }, ADMIN, { 'x-shop-id': storeB });
    ok('v1(3) consume/check 同 bizNo → 409 幂等', r.status === 409 && r.data.data.duplicate === true, r.data);
    r = await call('POST', '/api/v1/asset/admin/consume/check', { userId: A.id, consumeCount: 1, bizNo: 'x' }, null, { 'x-shop-id': storeB });
    ok('v1(3) consume/check 缺 Bearer → 401', r.status === 401, r.data);

    // ═══ 4) POST /api/v1/asset/admin/asset/adjust（超管票据 + bizNo 幂等） ═══
    const SUPER_EMAIL = 'v1super-' + Math.random().toString(36).slice(2, 8) + '@test.local';
    r = await call('POST', '/api/v1/asset/admin/asset/adjust', { userId: A.id, shopId: storeB, assetType: 'SHOP_TICKET', changeAmount: 4, remark: 'v1调账' }, ADMIN, { 'x-shop-id': storeB });
    ok('v1(4) adjust 无特权票据 → 403 needSuperAuth', r.status === 403 && r.data.data.needSuperAuth === true, r.data);
    const adjBiz = 'MADJ-V1-' + Date.now();
    let tk = await obtainSuperTicket(BASE, ADMIN, { email: SUPER_EMAIL });
    r = await call('POST', '/api/v1/asset/admin/asset/adjust', { userId: A.id, shopId: storeB, assetType: 'SHOP_TICKET', changeAmount: 4, remark: 'v1调账', bizNo: adjBiz }, ADMIN, { 'x-shop-id': storeB, 'x-super-ticket': tk });
    ok('v1(4) adjust 持票成功并返回 recordId', r.status === 200 && shapeV1(r.data) && r.data.data.success === true && !!r.data.data.recordId, r.data);
    ok('v1(4) adjust 资产类型用文档枚举回显', r.status === 200 && r.data.data.assetType === 'SHOP_TICKET' && r.data.data.changeAmount === 4, r.data && r.data.data);
    tk = await obtainSuperTicket(BASE, ADMIN, { email: SUPER_EMAIL });
    r = await call('POST', '/api/v1/asset/admin/asset/adjust', { userId: A.id, shopId: storeB, assetType: 'SHOP_TICKET', changeAmount: 4, remark: 'v1调账', bizNo: adjBiz }, ADMIN, { 'x-shop-id': storeB, 'x-super-ticket': tk });
    ok('v1(4) adjust 同 bizNo 幂等', r.status === 200 && r.data.data.duplicate === true, r.data);

    // ═══ 5) POST /api/v1/asset/admin/match/rewardTicket（eventId 幂等） ═══
    const ev = 'EV-V1-' + Date.now();
    const beforeB = (await call('GET', '/api/v1/asset/user/asset/query', null, B.token, { 'x-shop-id': storeB })).data.data.shopTicket;
    r = await call('POST', '/api/v1/asset/admin/match/rewardTicket', { eventId: ev, shopId: storeB, userIdList: [B.id, B.id], rewardTicketNum: 5, remark: 'v1赛事奖励' }, ADMIN, { 'x-shop-id': storeB });
    ok('v1(5) rewardTicket 成功（userId 去重）', r.status === 200 && shapeV1(r.data) && r.data.data.success === true && r.data.data.successCount === 1, r.data);
    const afterB = (await call('GET', '/api/v1/asset/user/asset/query', null, B.token, { 'x-shop-id': storeB })).data.data.shopTicket;
    ok('v1(5) rewardTicket +5 张', Number(afterB) === Number(beforeB) + 5, { beforeB, afterB });
    r = await call('POST', '/api/v1/asset/admin/match/rewardTicket', { eventId: ev, shopId: storeB, userIdList: [B.id], rewardTicketNum: 5 }, ADMIN, { 'x-shop-id': storeB });
    const afterB2 = (await call('GET', '/api/v1/asset/user/asset/query', null, B.token, { 'x-shop-id': storeB })).data.data.shopTicket;
    ok('v1(5) 同 eventId 幂等（资产不变）', r.status === 200 && Number(afterB2) === Number(afterB), { afterB2 });
    r = await call('POST', '/api/v1/asset/admin/match/rewardTicket', { eventId: 'EV-X-' + Date.now(), shopId: storeB, userIdList: [] }, ADMIN, { 'x-shop-id': storeB });
    ok('v1(5) 空 userIdList 被拒', r.status === 400, r.data);

    // ═══ 6) GET /api/v1/asset/admin/flow/page ═══
    r = await call('GET', '/api/v1/asset/admin/flow/page?pageSize=200', null, ADMIN);
    const flows = r.data.data && r.data.data.list || [];
    ok('v1(6) flow/page 可读', r.status === 200 && shapeV1(r.data) && typeof r.data.data.total === 'number' && Array.isArray(flows), r.data && r.data.data);
    ok('v1(6) flow/page assetType 为文档字符串枚举', flows.length > 0 && flows.every(x => typeof x.assetType === 'string'), flows[0] && flows[0].assetType);
    ok('v1(6) flow/page 含 before/after/bizType', flows.length > 0 && flows.every(x => typeof x.beforeAmount === 'number' && typeof x.afterAmount === 'number' && !!x.bizType), flows[0]);

    // ═══ 7) GET /api/v1/asset/admin/report/shop/day ═══
    const day = new Date().toISOString().slice(0, 10);
    r = await call('GET', '/api/v1/asset/admin/report/shop/day?shopId=' + storeB + '&day=' + day, null, ADMIN);
    const rep = r.data.data || {};
    ok('v1(7) report/shop/day 可读', r.status === 200 && shapeV1(r.data) && rep.shopId === storeB, r.data && r.data.data);
    ok('v1(7) report 口径字段齐全', r.status === 200 && typeof rep.rechargeTotal === 'number' && typeof rep.consumeStoreBalanceTotal === 'number', rep);
    r = await call('GET', '/api/v1/asset/admin/report/shop/day', null, ADMIN);
    ok('v1(7) report 不传 shopId → 全部门店汇总', r.status === 200 && Array.isArray(r.data.data.shops) && r.data.data.shops.length >= 2, r.data && r.data.data);

    // ═══ 8) GET /api/v1/asset/admin/sysOperateLog/page ═══
    r = await call('GET', '/api/v1/asset/admin/sysOperateLog/page?pageSize=50', null, ADMIN);
    const logs = r.data.data && r.data.data.list || [];
    ok('v1(8) sysOperateLog/page 可读', r.status === 200 && shapeV1(r.data) && typeof r.data.data.total === 'number' && Array.isArray(logs), r.data && r.data.data);
    ok('v1(8) sysOperateLog scope=all（超管）', r.status === 200 && r.data.data.scope === 'all', r.data && r.data.data);

    // ── 门店管理员行权限：强制落本店，越权别店被拒 ──
    const sh = { 'x-super-ticket': await obtainSuperTicket(BASE, ADMIN, { email: SUPER_EMAIL }) };
    r = await call('POST', '/api/admin/add', { username: 'v1store' + RUN, password: 'pass123456', role: 'storeadmin', storeIds: [storeB] }, ADMIN, sh);
    ok('v1-权限: 新增门店管理员（绑定 B 店）', r.status === 200, r.data);
    r = await call('POST', '/api/admin/login', { username: 'v1store' + RUN, password: 'pass123456' });
    const STORE_ADMIN = r.data.token;
    ok('v1-权限: 门店管理员登录', !!STORE_ADMIN, r.data);
    // 建一个 C 店用于越权测试
    r = await call('POST', '/api/admin/stores', { name: 'v1店C' }, ADMIN);
    const storeC = r.data.store && r.data.store.id;
    r = await call('POST', '/api/v1/asset/admin/consume/check', { userId: A.id, consumeCount: 1, bizNo: 'SP-V1-SCOPE-' + Date.now() }, STORE_ADMIN, { 'x-shop-id': storeB });
    ok('v1-权限: 店长可操作本店（X-Shop-Id=storeB）', r.status === 200 && r.data.data.success === true, r.data);
    r = await call('POST', '/api/v1/asset/admin/consume/check', { userId: A.id, consumeCount: 1, bizNo: 'SP-V1-SCOPE2-' + Date.now() }, STORE_ADMIN, { 'x-shop-id': storeC });
    ok('v1-权限: 店长越权别店（X-Shop-Id=storeC）→ 403', r.status === 403, r.data);

    console.log('\n[v1 适配层] 结果: ' + passed + ' 通过, ' + failed + ' 失败');
    process.exit(failed ? 1 : 0);
  } catch (e) {
    console.error('测试异常:', e);
    process.exit(1);
  } finally {
    if (child) try { child.kill(); } catch (e) {}
  }
})();
