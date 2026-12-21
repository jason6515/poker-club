/**
 * 验证：多门店（分店）体系 —— 门店管理 API + 门店隔离资产 + 全局通用资产 + 跨店隔离 + 停用拦截
 * 运行: node tests/verify-stores.js  (需先启动服务器，读 API_BASE / WS_URL)
 *
 * 覆盖需求：
 *  · 门店（分店）CRUD（仅超管可写），公开门店列表只读
 *  · 用户资产分层：门店隔离资产（余额 / 门票，按 storeId 归属）+ 全局通用资产（周票/月票/冠军卡/邀请函）
 *  · 门店充值 → 落到指定门店；门店发门票 → 落到指定门店
 *  · 赛事绑定举办门店 → 报名扣「赛事举办门店」的门票，不影响其他门店
 *  · 停用门店后拒绝写入
 */
const WebSocket = require('ws');
const BASE = process.env.API_BASE || 'http://127.0.0.1:9123';
const WS_URL = process.env.WS_URL || 'ws://127.0.0.1:9123';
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
const sleep = ms => new Promise(r => setTimeout(r, ms));
function connectWS(token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WS_URL + (token ? '?token=' + encodeURIComponent(token) : ''));
    ws.on('open', () => resolve(ws)); ws.on('error', reject);
  });
}

(async () => {
  // ── 管理员就绪 ──
  let r = await api('/api/admin/status');
  if (r.data.configured) r = await api('/api/admin/login', { method: 'POST', body: JSON.stringify({ username: 'admin', password: 'admin123' }) });
  else r = await api('/api/admin/setup', { method: 'POST', body: JSON.stringify({ username: 'admin', password: 'admin123' }) });
  ADMIN_TOKEN = r.data.token;
  ok('管理员就绪', !!ADMIN_TOKEN);

  // ── 门店列表：默认含主店 ──
  r = await api('/api/admin/stores');
  ok('门店列表可读', r.status === 200 && Array.isArray(r.data.stores), r.data);
  const mainStore = (r.data.stores || []).find(s => s.isMain) || (r.data.stores || [])[0];
  ok('默认存在主店', !!mainStore && !!mainStore.id, mainStore);
  ok('超管可管理门店', r.data.canManage === true, r.data.canManage);

  // ── 新增门店 ──
  r = await api('/api/admin/stores', { method: 'POST', body: JSON.stringify({ name: '城东店' }) });
  const storeB = r.data.store && r.data.store.id;
  ok('新增门店成功', r.status === 200 && !!storeB, r.data);
  ok('门店带独立财务账户', !!(r.data.store && /^FIN-/.test(r.data.store.financeAccountId || '')), r.data.store);

  // ── 公开门店列表含新店（选手端 / 小程序充值选择用） ──
  r = await api('/api/stores');
  ok('公开门店列表含新店', (r.data.stores || []).some(s => s.id === storeB), r.data);
  r = await api('/api/config');
  ok('/api/config.stores 含新店', Array.isArray(r.data.stores) && r.data.stores.some(s => s.id === storeB), r.data.stores);

  // ── 注册用户：初始门店资产为空 ──
  r = await api('/api/register', { method: 'POST', body: JSON.stringify({ nickname: '多店甲', phone: '13900000201', password: 'abc123', email: 'verifystores1@test.local' }) });
  const tokenU = r.data.token, idU = r.data.user && r.data.user.id;
  ok('注册用户', r.status === 200 && !!tokenU, r.data);
  // 多门店：storeAssetList 覆盖「全部门店」（含资产为 0 的）——只列非零门店会让新注册用户
  // 在选手端看不到任何门店、也无法切换门店（门店维度是完整的用户资产维度）
  const _sl = r.data.user.storeAssetList || [];
  ok('初始 storeAssetList 覆盖全部门店且均为 0', Array.isArray(_sl) && _sl.length >= 2
    && _sl.every(x => (Number(x.balance) || 0) === 0 && (Number(x.ticket) || 0) === 0 && !!x.storeName), _sl);
  ok('storeAssetList 含主店与新建门店', _sl.some(x => x.storeId === mainStore.id) && _sl.some(x => x.storeId === storeB), _sl.map(x => x.storeId));
  ok('初始周票为 0', r.data.user.weekTicket === 0, r.data.user.weekTicket);

  // ── 充值：B 店充 200（主店不充） ──
  r = await api('/api/admin/recharge', { method: 'POST', body: JSON.stringify({ userId: idU, amount: 200, storeId: storeB, note: 'B店充值' }) });
  ok('B店充值成功', r.status === 200, r.data);

  // ── 发门票：主店 1 张、B 店 3 张（门店隔离） ──
  r = await api('/api/admin/issue-ticket', { method: 'POST', body: JSON.stringify({ userId: idU, count: 1, kind: 'ticket', storeId: mainStore.id }) });
  ok('主店发门票成功', r.status === 200, r.data);
  r = await api('/api/admin/issue-ticket', { method: 'POST', body: JSON.stringify({ userId: idU, count: 3, kind: 'ticket', storeId: storeB }) });
  ok('B店发门票成功', r.status === 200, r.data);

  // ── 校验门店隔离资产 ──
  r = await api('/api/me?token=' + tokenU);
  const u = r.data.user;
  const list = u.storeAssetList || [];
  const atB = list.find(s => s.storeId === storeB) || {};
  const atMain = list.find(s => s.storeId === mainStore.id) || {};
  ok('门店资产列表含两店', list.length >= 2, list);
  ok('B店余额 = 200', Number(atB.balance) === 200, atB);
  ok('B店门票 = 3', Number(atB.ticket) === 3, atB);
  ok('主店门票 = 1', Number(atMain.ticket) === 1, atMain);
  ok('主店余额 = 0（未充值）', Number(atMain.balance) === 0, atMain);
  ok('门店资产带门店名', !!atB.storeName, atB);

  // ── 赛事绑定 B 店：报名扣 B 店门票 ──
  const ws = await connectWS(ADMIN_TOKEN);
  const tid = 't_store_' + Date.now();
  const t = {
    id: tid, name: 'B店赛事', status: 'pending', storeId: storeB,
    type: 'daily', entryTickets: 2, tableSize: 9, maxPlayers: 0, maxTables: 0,
    startingStack: 20000, startTime: new Date(Date.now() + 3600000).toISOString(),
    players: [], _ts: Date.now() + 1000,
  };
  ws.send(JSON.stringify({ type: 'data_updated', tournamentId: tid, data: t }));
  await sleep(800);

  r = await api('/api/tournaments');
  const mirrored = (r.data.tournaments || []).find(x => x.id === tid);
  ok('赛事镜像已同步且带 storeId', !!mirrored && mirrored.storeId === storeB, mirrored && mirrored.storeId);

  r = await api('/api/signup', { method: 'POST', body: JSON.stringify({ token: tokenU, tournamentId: tid }) });
  ok('报名成功（扣 B 店门票）', r.status === 200, r.data);

  r = await api('/api/me?token=' + tokenU);
  const B2 = ((r.data.user.storeAssetList || []).find(s => s.storeId === storeB) || {});
  const M2 = ((r.data.user.storeAssetList || []).find(s => s.storeId === mainStore.id) || {});
  ok('B店门票扣 2 → 1', Number(B2.ticket) === 1, B2);
  ok('主店门票不受影响 = 1', Number(M2.ticket) === 1, M2);

  // ── 跨店隔离：B 店门票不足以再报一场需 2 张的 B 店赛事 ──
  const tid2 = 't_store2_' + Date.now();
  ws.send(JSON.stringify({ type: 'data_updated', tournamentId: tid2, data: Object.assign({}, t, { id: tid2, name: 'B店赛事2', players: [], _ts: Date.now() + 2000 }) }));
  await sleep(800);
  r = await api('/api/signup', { method: 'POST', body: JSON.stringify({ token: tokenU, tournamentId: tid2 }) });
  ok('B店门票不足被拦截', r.status === 400, r.data);

  // ── 停用门店：拒绝写入 ──
  r = await api('/api/admin/stores', { method: 'POST', body: JSON.stringify({ id: storeB, name: '城东店', status: 'disabled' }) });
  ok('停用门店成功', r.status === 200 && r.data.store && r.data.store.status === 'disabled', r.data);
  r = await api('/api/admin/recharge', { method: 'POST', body: JSON.stringify({ userId: idU, amount: 50, storeId: storeB }) });
  ok('停用门店拒绝充值', r.status === 400, r.data);
  r = await api('/api/stores');
  ok('停用门店不出现在公开列表', !(r.data.stores || []).some(s => s.id === storeB), r.data.stores);

  // ── 全局通用资产：月票不绑门店 ──
  r = await api('/api/admin/issue-ticket', { method: 'POST', body: JSON.stringify({ userId: idU, count: 2, kind: 'monthly' }) });
  ok('发月票成功（全局通用）', r.status === 200, r.data);
  r = await api('/api/me?token=' + tokenU);
  ok('月票计入全局资产 = 2', (r.data.user.monthlyTickets || 0) === 2, r.data.user.monthlyTickets);

  // ── 分店管理员数据隔离：只能看到本店余额/门票 + 本店流水；全局资产（公共数据）可见 ──
  const { superTicketHeaders } = require('./lib-super-auth');
  const SUPER_EMAIL = 'stores-super-' + Math.random().toString(36).slice(2, 8) + '@test.local';
  await api('/api/admin/stores', { method: 'POST', body: JSON.stringify({ id: storeB, name: '城东店', status: 'active' }) }); // 复用以避免停用影响后续
  // 先在主店给同一用户充一笔，制造「别店流水」用于验证隔离
  await api('/api/admin/recharge', { method: 'POST', body: JSON.stringify({ userId: idU, amount: 66, storeId: mainStore.id }) });
  const sh = await superTicketHeaders(BASE, ADMIN_TOKEN, { email: SUPER_EMAIL });
  const RUN2 = String(Date.now()).slice(-7);
  r = await api('/api/admin/add', { method: 'POST', body: JSON.stringify({ username: 'sa' + RUN2, password: 'pass123456', role: 'storeadmin', storeIds: [storeB] }) }, sh);
  ok('新增门店管理员（绑定 B 店）', r.status === 200, r.data);
  const saveToken = ADMIN_TOKEN;
  r = await api('/api/admin/login', { method: 'POST', body: JSON.stringify({ username: 'sa' + RUN2, password: 'pass123456' }) });
  ADMIN_TOKEN = r.data.token;
  ok('门店管理员登录', !!ADMIN_TOKEN, r.data);
  r = await api('/api/admin/users');
  const su = (r.data.users || []).find(x => x.id === idU) || {};
  // 此刻：B 店 余额 200 / 门票 1（报名扣 2）；主店 余额 66 / 门票 1
  ok('店长视图：余额 = 本店值 200（非主店 66）', Number(su.balance) === 200, su.balance);
  ok('店长视图：门票 = 本店值 1', Number(su.tickets) === 1, su.tickets);
  ok('店长视图：看不到跨店资产映射', !su.storeAssets || Object.keys(su.storeAssets).length === 0, su.storeAssets);
  ok('店长视图：storeAssetList 仅本店', Array.isArray(su.storeAssetList) && su.storeAssetList.length === 1 && su.storeAssetList[0].storeId === storeB, su.storeAssetList);
  ok('店长视图：公共数据（月票）仍可见', Number(su.monthlyTickets) === 2, su.monthlyTickets);
  ok('店长视图：流水不含别店（无主店记录）',
    (su.transactions || []).length > 0 && (su.transactions || []).every(tx => (tx.storeId || mainStore.id) === storeB), (su.transactions || []).map(tx => tx.storeId));
  // 选手档案接口（/api/user-profile/:key）不在 /api/admin/ 下，需显式带管理员 token；
  // 店长看档案同样必须按门店作用域（否则可通过档案看到该用户其他门店的资产）
  r = await api('/api/user-profile/' + encodeURIComponent(idU), undefined, { 'x-admin-token': ADMIN_TOKEN });
  const pu = (r.data && r.data.user) || {};
  ok('店长看选手档案：余额为本店值 200', r.status === 200 && Number(pu.balance) === 200, pu.balance);
  ok('店长看选手档案：storeAssetList 仅本店', Array.isArray(pu.storeAssetList) && pu.storeAssetList.length === 1 && pu.storeAssetList[0].storeId === storeB, pu.storeAssetList);
  ok('店长看选手档案：公共数据（月票）可见', Number(pu.monthlyTickets) === 2, pu.monthlyTickets);
  // 会员流水接口（/api/admin/user-transactions）也必须按门店作用域过滤（曾直接裸返回该用户全部门店流水）
  r = await api('/api/admin/user-transactions?userId=' + encodeURIComponent(idU));
  const stx = r.data.transactions || [];
  ok('店长看会员流水：只含本店（无其他门店记录）',
    r.status === 200 && Array.isArray(stx) && stx.length > 0 && stx.every(tx => (tx.storeId || mainStore.id) === storeB),
    (r.data.scopeStore || '') + ' | ' + stx.map(tx => tx.storeId).join(','));
  // 管理员写操作的返回体同样不得回传跨店资产（曾用 publicUser(user) 裸返回，泄露该用户全部门店资产与流水）
  r = await api('/api/admin/issue-ticket', { method: 'POST', body: JSON.stringify({ userId: idU, count: 1, kind: 'week' }) });
  const wu = (r.data && r.data.user) || {};
  ok('店长发放后回传：无跨店资产映射', r.status === 200 && (!wu.storeAssets || Object.keys(wu.storeAssets).length === 0), wu.storeAssets);
  ok('店长发放后回传：storeAssetList 仅本店', Array.isArray(wu.storeAssetList) && wu.storeAssetList.length === 1 && wu.storeAssetList[0].storeId === storeB,
    (wu.storeAssetList || []).map(x => x.storeId));
  ok('店长发放后回传：流水不含别店', (wu.transactions || []).every(tx => (tx.storeId || mainStore.id) === storeB), (wu.transactions || []).map(tx => tx.storeId));
  ADMIN_TOKEN = saveToken;
  r = await api('/api/admin/users');
  const au = (r.data.users || []).find(x => x.id === idU) || {};
  ok('超管视图：可见跨店流水（含主店充值）', (au.transactions || []).some(tx => (tx.storeId || mainStore.id) === mainStore.id), (au.transactions || []).length);
  ok('超管视图：余额 = 主店顶层值 66', Number(au.balance) === 66, au.balance);
  r = await api('/api/user-profile/' + encodeURIComponent(idU), undefined, { 'x-admin-token': ADMIN_TOKEN });
  const pu2 = (r.data && r.data.user) || {};
  ok('超管看选手档案：门店资产含两家店', Array.isArray(pu2.storeAssetList) && pu2.storeAssetList.length >= 2, (pu2.storeAssetList || []).map(x => x.storeId));

  console.log('\n结果: ' + passed + ' 通过, ' + failed + ' 失败');
  try { ws.close(); } catch (e) {}
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
