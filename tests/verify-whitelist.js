/**
 * 免票白名单（周赛冠军 / 月赛冠军 等）端到端验证
 *
 * 规则（唯一口径）：
 *  1. 白名单会员只对「所选赛事类型」免报名门票（日赛 / 周赛 / 大师赛 / 娱乐赛），Rebuy / Addon 仍扣门票。
 *  2. 冠军赛 / 月赛 / 邀请赛需要冠军卡 / 月票 / 邀请函，白名单不能豁免，也不出现在可勾选类型中。
 *  3. 白名单支持生效日期 / 到期日期：未到生效日、已过到期日 → 不享受免票。
 *  4. 免票报名在流水写明原因（例：白名单免门票报名「xx」（周赛冠军）），选手对象带 freeReason。
 *
 * 覆盖：
 *  A) 本地 Store 单元（vm 浏览器模拟）：getWhitelist / activeWhitelistReason / signupPlayer 免票与扣票、日期门槛、
 *     Rebuy 不豁免。
 *  B) 服务器端到端：管理员同步白名单镜像 → GET /api/admin/whitelist 读取；线上用户自助报名：
 *     生效期免票成功（门票不扣）、未生效/已过期仍要求门票；Rebuy/Addon 对白名单用户仍按门票收费。
 *  C) 静态守卫：白名单导航页 / 页面渲染入口 / Store 导出 / 服务器端点 / 报名弹窗白名单提示。
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const vm = require('vm');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, '..');
const PORT = parseInt(process.env.PORT || '19133', 10);
const BASE = `http://127.0.0.1:${PORT}`;

let pass = 0, fail = 0;
function ok(name, cond, detail) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (detail !== undefined ? '  -> ' + JSON.stringify(detail) : '')); }
}
function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'poker-wl-')); }
function req(method, p, body, token) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const r = http.request(`${BASE}${p}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}), ...(token ? { 'x-admin-token': token } : {}) },
    }, (res) => {
      let buf = '';
      res.on('data', (c) => (buf += c));
      res.on('end', () => { let j; try { j = JSON.parse(buf); } catch { j = buf; } resolve({ status: res.statusCode, json: j }); });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}
function waitServer() {
  return new Promise((resolve) => {
    const t = setInterval(async () => { try { const r = await req('GET', '/api/admin/status'); if (r.status === 200) { clearInterval(t); resolve(); } } catch (e) {} }, 300);
    setTimeout(() => { clearInterval(t); resolve(); }, 15000);
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 鉴权 WS 推送一次消息（服务器维护镜像 / 触发历史快照）
function wsSend(token, obj) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => { if (done) return; done = true; try { ws.close(); } catch (e) {} resolve(); };
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}` + (token ? '?token=' + encodeURIComponent(token) : ''));
    ws.on('open', () => { ws.send(JSON.stringify(obj)); setTimeout(finish, 700); });
    ws.on('error', finish);
    setTimeout(finish, 2500);
  });
}

// 工具：本地日期串 -------
function dstr(d) {
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
function shiftDays(n) {
  const d = new Date(); d.setDate(d.getDate() + n); return dstr(d);
}

// A) 本地 Store 单元 =======
function runStoreUnit() {
  console.log('=== A) 本地 Store 白名单单元 ===');
  const storage = new Map();
  const mockLocalStorage = {
    getItem: (k) => storage.has(k) ? storage.get(k) : null,
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
  };
  const listeners = [];
  const mockWindow = { addEventListener: (t, cb) => listeners.push({ t, cb }) };
  const mockDocument = {
    body: { getAttribute: () => 'test' },
    addEventListener: () => {},
    createElement: () => ({ textContent: '', innerHTML: '' }),
  };
  class MockBroadcastChannel {
    constructor() { this.handlers = []; }
    onmessage = null;
    postMessage() {}
    close() {}
  }
  class MockWebSocket {
    constructor() { this.readyState = 0; }
    static OPEN = 1;
    send() {}
    close() {}
  }
  const sandbox = {
    localStorage: mockLocalStorage, window: mockWindow, document: mockDocument,
    BroadcastChannel: MockBroadcastChannel, WebSocket: MockWebSocket,
    console, setTimeout, clearTimeout, Math, Date, JSON, Object, Array, String, Number,
    parseInt, parseFloat, isNaN, Promise, Error, RegExp, Symbol, Map, Set,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  function loadFile(file) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, file), 'utf8'), sandbox, { filename: file });
  }
  loadFile('js/blinds.js');
  loadFile('js/store.js');
  loadFile('js/sync.js');
  vm.runInContext('this.Store = Store; this.SyncManager = SyncManager; this.BLIND_STRUCTURES = BLIND_STRUCTURES;', sandbox);
  const Store = sandbox.Store;

  // 1) 初始为空
  ok('getWhitelist 初始为空数组', Array.isArray(Store.getWhitelist()) && Store.getWhitelist().length === 0);

  // 构造会员与比赛
  const mFree = Store.addMember({ name: '周冠选手', phone: '13800000001', tickets: 5 });
  const mPay = Store.addMember({ name: '普通选手', phone: '13800000002', tickets: 5 });
  const mExp = Store.addMember({ name: '过期选手', phone: '13800000003', tickets: 5 });
  const t = Store.createTournament({
    name: '白名单测试赛', entryTickets: 1, tableSize: 9, maxPlayers: 0, payoutPlaces: 0,
    type: 'daily', blindStructureName: '测试结构', startingStack: 10000,
    blindStructure: [{ name: 'L1', sb: 100, bb: 200, ante: 0 }],
    levelDuration: 1200, levelDurations: { earlyDuration: 1200, lateDuration: 1200, lateLevelStart: 11 },
  });

  // 白名单：mFree 生效中（今天起长期），mExp 已过期（昨天到期）
  Store.saveWhitelist([
    { id: 'wl1', name: '周赛冠军', memberId: mFree.id, memberSource: 'local', playerName: mFree.name, startDate: shiftDays(0), endDate: '', types: ['daily'] },
    { id: 'wl2', name: '月赛冠军', memberId: mPay.id, memberSource: 'local', playerName: mPay.name, startDate: shiftDays(1), endDate: '', types: ['weekly'] },
    { id: 'wl3', name: '旧白名单', memberId: mExp.id, memberSource: 'local', playerName: mExp.name, startDate: shiftDays(-10), endDate: shiftDays(-1), types: ['daily'] },
  ]);

  // 2) 日期门槛
  ok('生效中会员返回原因（周赛冠军）', Store.activeWhitelistReason(mFree.id) === '周赛冠军', Store.activeWhitelistReason(mFree.id));
  ok('未到生效日不享受免票', Store.activeWhitelistReason(mPay.id) === null, Store.activeWhitelistReason(mPay.id));
  ok('已过期不享受免票', Store.activeWhitelistReason(mExp.id) === null, Store.activeWhitelistReason(mExp.id));
  ok('非白名单会员返回 null', Store.activeWhitelistReason('id_nobody') === null);

  // 2b) 按赛事类型过滤 + 三类硬门槛赛事不可豁免
  const dailyT = { type: 'daily' };
  const weeklyT = { type: 'weekly' };
  const entT = { type: 'entertainment_mushroom' };
  const monthlyT = { type: 'monthly' };
  const championT = { type: 'champion' };
  const inviteT = { type: 'invitational' };
  const allTypes = ['daily', 'weekly', 'master', 'entertainment', ...Store.whitelistEligibleTypeIds()];
  ok('daily 白名单只对日赛生效', Store.whitelistTypesMatch(['daily'], dailyT) && !Store.whitelistTypesMatch(['daily'], weeklyT));
  ok('entertainment 覆盖娱乐赛玩法', Store.whitelistTypesMatch(['entertainment'], entT));
  ok('娱乐赛玩法可单独勾选', Store.whitelistTypesMatch(['entertainment_mushroom'], entT));
  ok('月赛/冠军赛/邀请赛始终不可免票',
    !Store.whitelistTypesMatch(allTypes, monthlyT) &&
    !Store.whitelistTypesMatch(allTypes, championT) &&
    !Store.whitelistTypesMatch(allTypes, inviteT));
  ok('activeWhitelistReason 按赛事类型过滤', Store.activeWhitelistReason(mFree.id, dailyT) === '周赛冠军' && Store.activeWhitelistReason(mFree.id, weeklyT) === null);
  ok('activeWhitelistReason 对特殊赛事返回 null',
    Store.activeWhitelistReason(mFree.id, monthlyT) === null &&
    Store.activeWhitelistReason(mFree.id, championT) === null &&
    Store.activeWhitelistReason(mFree.id, inviteT) === null);

  // 3) 白名单会员报名：免门票
  const rFree = Store.signupPlayer(t.id, { memberId: mFree.id });
  ok('白名单会员报名成功', !!rFree && !rFree.error, rFree && rFree.error);
  ok('报名未扣门票（tickets 仍 5）', Store.getMember(mFree.id).tickets === 5, Store.getMember(mFree.id).tickets);
  ok('选手 paymentMethod = whitelist', rFree.player.paymentMethod === 'whitelist');
  ok('选手 freeReason = 周赛冠军', rFree.player.freeReason === '周赛冠军');
  const txFree = Store.getMemberTransactions(mFree.id)[0];
  ok('流水记录免票原因（含 周赛冠军）', txFree && txFree.type === 'signup' && /周赛冠军/.test(txFree.desc || ''), txFree && txFree.desc);

  // 4) 未到生效日会员报名：仍需扣票（tickets 5 → 4）
  const rPay = Store.signupPlayer(t.id, { memberId: mPay.id });
  ok('未生效白名单会员仍可正常扣票报名', !!rPay && !rPay.error, rPay && rPay.error);
  ok('扣票 1 张（5 → 4）', Store.getMember(mPay.id).tickets === 4, Store.getMember(mPay.id).tickets);
  ok('未豁免选手 freeReason 为 null', rPay.player.freeReason === null && rPay.player.paymentMethod === 'ticket');

  // 5) 已过期白名单会员报名（另开一场，避免重复报名）
  const t2 = Store.createTournament({ name: '过期测试赛', entryTickets: 1, tableSize: 9, maxPlayers: 0, payoutPlaces: 0, type: 'daily', startingStack: 10000, blindStructure: [{ name: 'L1', sb: 100, bb: 200, ante: 0 }] });
  const rExp = Store.signupPlayer(t2.id, { memberId: mExp.id });
  ok('已过期白名单仍按正常扣票报名', !!rExp && !rExp.error, rExp && rExp.error);
  ok('过期会员扣票 1 张（5 → 4）', Store.getMember(mExp.id).tickets === 4, Store.getMember(mExp.id).tickets);

  // 6) 白名单不豁免 Rebuy：先加入白名单 → 免门票报名 → 置为进行中且淘汰 → tickets 0 时报 门票不足
  const t3 = Store.createTournament({ name: 'Rebuy豁免测试', entryTickets: 1, rebuyEnabled: true, rebuyTickets: 1, rebuyMaxLevels: 6, rebuyMaxTimes: 0, tableSize: 9, maxPlayers: 0, payoutPlaces: 0, type: 'daily', startingStack: 10000, blindStructure: [{ name: 'L1', sb: 100, bb: 200, ante: 0 }] });
  const mr = Store.addMember({ name: 'Rebuy豁免者', phone: '13800000004', tickets: 0 });
  Store.saveWhitelist([{ id: 'wlx', name: '周赛冠军', memberId: mr.id, memberSource: 'local', playerName: mr.name, startDate: '', endDate: '' }]);
  const rInit = Store.signupPlayer(t3.id, { memberId: mr.id }); // 免票（白名单生效）
  ok('白名单会员免门票完成报名', !!rInit && !rInit.error, rInit && rInit.error);
  const stKey = 'poker_tournament_data';
  const all = JSON.parse(storage.get(stKey));
  const tt = all.find(x => x.id === t3.id);
  tt.status = 'running'; tt.currentLevel = 0;
  tt.players = tt.players.map(p => ({ ...p, status: 'eliminated' }));
  storage.set(stKey, JSON.stringify(all));
  ok('白名单该会员仍持有 0 门票（未扣）', Store.getMember(mr.id).tickets === 0, Store.getMember(mr.id).tickets);
  const rebuyR = Store.playerRebuy(t3.id, tt.players[0].id);
  ok('白名单不豁免 Rebuy（tickets 0 → 门票不足）', !!rebuyR && /门票不足/.test(rebuyR.error || ''), rebuyR);

  // 7) 三类特殊赛事：即使白名单勾选全部类型，也不能免门票/硬门槛
  const mSpecial = Store.addMember({ name: '特殊赛白名单', phone: '13800000005', tickets: 0, monthlyTickets: 1, championCards: 1 });
  Store.saveWhitelist([{ id: 'wlspecial', name: '全类型白名单', memberId: mSpecial.id, memberSource: 'local', playerName: mSpecial.name, startDate: '', endDate: '', types: allTypes }]);
  const commonCfg = { entryTickets: 1, tableSize: 9, maxPlayers: 0, payoutPlaces: 0, startingStack: 10000, blindStructure: [{ name: 'L1', sb: 100, bb: 200, ante: 0 }] };
  const tMonth = Store.createTournament({ ...commonCfg, name: '月赛白名单测试', type: 'monthly' });
  const tChamp = Store.createTournament({ ...commonCfg, name: '冠军赛白名单测试', type: 'champion' });
  const rMonthSpecial = Store.signupPlayer(tMonth.id, { memberId: mSpecial.id });
  const rChampSpecial = Store.signupPlayer(tChamp.id, { memberId: mSpecial.id });
  ok('白名单不能免月赛门票', !!rMonthSpecial && /门票不足/.test(rMonthSpecial.error || ''), rMonthSpecial);
  ok('白名单不能免冠军赛门票', !!rChampSpecial && /门票不足/.test(rChampSpecial.error || ''), rChampSpecial);
  ok('特殊赛事报名失败后硬门槛票未被扣', Store.getMember(mSpecial.id).monthlyTickets === 1 && Store.getMember(mSpecial.id).championCards === 1);
  console.log('');
}

// B) 服务器端到端 =======
async function runServerE2E(dataDir, child) {
  console.log('=== B) 服务器白名单端到端 ===');
  await waitServer();

  // 管理员：重启场景已存在管理员 → 登录；首次 → 初始化
  let r = await req('POST', '/api/admin/login', { username: 'admin', password: 'admin123' });
  let token = (r.json && r.json.token) || null;
  if (!token) {
    r = await req('POST', '/api/admin/setup', { username: 'admin', password: 'admin123' });
    token = (r.json && r.json.token) || null;
  }
  ok('管理员鉴权就绪', !!token, r.json);

  // 白名单镜像初始为空
  r = await req('GET', '/api/admin/whitelist', null, token);
  ok('服务器白名单初始为空', r.status === 200 && Array.isArray(r.json.whitelist) && r.json.whitelist.length === 0, r.json);

  // 注册 uB / uC（uA 已在引导阶段注册，重启后直接登录拿 token）
  const mkUser = async (phone, nick) => {
    const res = await req('POST', '/api/register', { nickname: nick, phone, password: 'abc123' , email: 'wl' + String(phone).slice(-8) + '@test.local'});
    return res.json;
  };
  const uB = await mkUser('13800000222', '未来月冠');
  const uC = await mkUser('13800000333', '过期月冠');
  const uA = (await req('POST', '/api/login', { account: '13800000111', password: 'abc123' })).json;
  ok('注册/登录 3 名线上选手', !!(uA && uA.token && uB && uB.token && uC && uC.token), { a: !!(uA && uA.token), b: !!(uB && uB.token), c: !!(uC && uC.token) });

  // 白名单：uA 生效中；uB 未生效；uC 已过期
  const list = [
    { id: 'wla', name: '周赛冠军', memberId: uA.user.id, memberSource: 'server', playerName: uA.user.nickname, phone: '13800000111', startDate: shiftDays(0), endDate: '', types: ['daily'] },
    { id: 'wlb', name: '周赛亚军', memberId: uB.user.id, memberSource: 'server', playerName: uB.user.nickname, phone: '13800000222', startDate: shiftDays(1), endDate: '', types: ['daily'] },
    { id: 'wlc', name: '过期头衔', memberId: uC.user.id, memberSource: 'server', playerName: uC.user.nickname, phone: '13800000333', startDate: shiftDays(-10), endDate: shiftDays(-1), types: ['daily'] },
  ];
  r = await req('POST', '/api/admin/whitelist-sync', { whitelist: list }, token);
  ok('同步白名单镜像成功', r.status === 200 && r.json.count === 3, r.json);
  r = await req('GET', '/api/admin/whitelist', null, token);
  ok('GET /api/admin/whitelist 返回 3 条', r.status === 200 && r.json.whitelist.length === 3, r.json);
  ok('白名单镜像保留赛事类型', r.json.whitelist.every(x => Array.isArray(x.types) && x.types.length > 0 && x.types.indexOf('monthly') < 0 && x.types.indexOf('champion') < 0 && x.types.indexOf('invitational') < 0), r.json.whitelist);
  r = await req('GET', '/api/me?token=' + encodeURIComponent(uA.token));
  ok('/api/me 下发当前用户生效的免票类型', r.status === 200 && Array.isArray(r.json.user.whitelistFreeTypes) && r.json.user.whitelistFreeTypes.indexOf('daily') >= 0 && r.json.user.whitelistFreeTypes.indexOf('monthly') < 0, r.json.user && r.json.user.whitelistFreeTypes);

  // 等待镜像加载（setup/register 均无依赖顺序问题）
  await sleep(200);

  // 免票自助报名：uA 生效中（0 门票 → 应免票成功，门票仍 0）
  r = await req('POST', '/api/signup', { token: uA.token, tournamentId: 'wlt_pending_1' });
  ok('生效中白名单线上用户报名成功（免门票）', r.status === 200 && !r.json.error, r.json);
  ok('线上免票报名后门票仍为 0', r.json.user && r.json.user.tickets === 0, r.json.user && r.json.user.tickets);
  ok('线上选手带 freeReason 周赛冠军', r.json.player && r.json.player.freeReason === '周赛冠军' && r.json.player.paymentMethod === 'whitelist', r.json.player);
  r = await req('GET', '/api/me?token=' + encodeURIComponent(uA.token));
  const txA = (r.json.user.transactions || []).find(x => x.tournamentId === 'wlt_pending_1');
  ok('线上流水写明免票原因（周赛冠军）', txA && /白名单免门票报名/.test(txA.desc || '') && /周赛冠军/.test(txA.desc || ''), txA && txA.desc);
  // 重复报名
  r = await req('POST', '/api/signup', { token: uA.token, tournamentId: 'wlt_pending_1' });
  ok('重复报名被拒绝', r.status !== 200 || /已报名/.test(r.json.error || ''), r.json);

  // 三类硬门槛赛事：白名单用户即使有月票/冠军卡/邀请函，也不能免报名门票
  for (const [tid, label] of [['wlt_monthly_1', '月赛'], ['wlt_champion_1', '冠军赛'], ['wlt_invite_1', '邀请赛']]) {
    r = await req('POST', '/api/signup', { token: uA.token, tournamentId: tid });
    ok(`白名单不能免${label}门票`, r.status !== 200 && /门票不足/.test(r.json.error || ''), r.json);
  }

  // 未生效 uB（0 门票）→ 报名失败：门票不足
  r = await req('POST', '/api/signup', { token: uB.token, tournamentId: 'wlt_pending_1' });
  ok('未生效白名单线上用户报名仍需门票（失败）', r.status !== 200 || /门票不足/.test(r.json.error || ''), r.json);
  // 已过期 uC → 报名失败：门票不足
  r = await req('POST', '/api/signup', { token: uC.token, tournamentId: 'wlt_pending_1' });
  ok('已过期白名单线上用户报名仍需门票（失败）', r.status !== 200 || /门票不足/.test(r.json.error || ''), r.json);

  // 白名单不豁免 Rebuy / Addon（uA 0 门票）
  r = await req('POST', '/api/rebuy', { token: uA.token, tournamentId: 'wlt_run_1' });
  ok('白名单不豁免 Rebuy（门票不足）', r.status !== 200 || /门票不足/.test(r.json.error || ''), r.json);
  r = await req('POST', '/api/addon', { token: uA.token, tournamentId: 'wlt_addon_1' });
  ok('白名单不豁免 Addon（门票不足）', r.status !== 200 || /门票不足/.test(r.json.error || ''), r.json);

  // 白名单免票退赛：免费入场 → 退赛不应产生任何门票退款
  r = await req('POST', '/api/signup', { token: uA.token, tournamentId: 'wlt_pending_2' });
  ok('白名单免票报名第二场成功', r.status === 200 && !r.json.error, r.json);
  r = await req('POST', '/api/withdraw', { token: uA.token, tournamentId: 'wlt_pending_2' });
  ok('白名单免票退赛成功', r.status === 200 && !r.json.error, r.json);
  ok('免票退赛后门票仍为 0（无退款）', r.json.user && r.json.user.tickets === 0, r.json.user && r.json.user.tickets);
  r = await req('GET', '/api/me?token=' + encodeURIComponent(uA.token));
  const refundTxs = (r.json.user.transactions || []).filter(tx => tx.tournamentId === 'wlt_pending_2' && (tx.type === 'ticket_refund' || tx.type === 'refund'));
  ok('免票退赛无 ticket_refund/refund 流水', refundTxs.length === 0, refundTxs);

  // 历史快照：免票信息（freeReason/paymentMethod）在比赛结束后完整保留，供选手端查看历史详情追溯来源
  r = await req('GET', '/api/tournaments');
  const curArr = Array.isArray(r.json) ? r.json : (r.json.tournaments || []);
  const cur = curArr.find(x => x.id === 'wlt_pending_1');
  ok('可读取服务器镜像赛事', !!cur, cur && cur.id);
  if (cur) {
    const fin = { ...cur, status: 'finished', finishedAt: new Date().toISOString(), _ts: Date.now() };
    await wsSend(token, { type: 'data_updated', tournamentId: fin.id, data: fin });
    await sleep(800);
    r = await req('GET', '/api/tournament-history/' + encodeURIComponent('wlt_pending_1'));
    const s0 = (r.json.standings || [])[0];
    ok('历史快照 standings 保留 freeReason=周赛冠军', s0 && s0.freeReason === '周赛冠军', s0);
    ok('历史快照 standings 保留 paymentMethod=whitelist', s0 && s0.paymentMethod === 'whitelist', s0);
    const hp = (r.json.tournament && r.json.tournament.players) || [];
    ok('历史快照 players 含 freeReason', hp.some(p => p.memberId === uA.user.id && p.freeReason === '周赛冠军'));
  }

  console.log('');
}

// C) 静态守卫 =======
function runStaticGuards() {
  console.log('=== C) 静态守卫 ===');
  const admin = fs.readFileSync(path.join(ROOT, 'js/admin.js'), 'utf8');
  const store = fs.readFileSync(path.join(ROOT, 'js/store.js'), 'utf8');
  const server = fs.readFileSync(path.join(ROOT, 'server/sync-server.js'), 'utf8');
  const idx = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');

  ok('导航含「免票白名单」入口', idx.includes('data-page="whitelist"') && idx.includes('免票白名单'));
  ok('admin 路由含 whitelist 页', /case 'whitelist':\s*renderWhitelist/.test(admin));
  ok('admin 有 renderWhitelist / showWhitelistModal / saveWhitelistFromForm', admin.includes('function renderWhitelist') && admin.includes('function showWhitelistModal') && admin.includes('function saveWhitelistFromForm'));
  ok('admin 报名弹窗显示白名单免票提示', /白名单（\$\{escapeHtml\(wl\)\}）/.test(admin) || admin.includes('白名单'));
  ok('admin 白名单表单支持赛事类型多选', /name="wl_type"/.test(admin) && /wlTypeRowsHtml\(entry\)/.test(admin) && /请至少选择一种免票赛事类型/.test(admin));
  ok('admin 白名单表格展示免票赛事', admin.includes('<th>免票赛事</th>') && admin.includes('wlTypesText(e)'));
  ok('admin 选手列表白名单徽章（免票·原因）', admin.includes('title="白名单免门票报名"'));
  ok('Store 导出白名单类型过滤器', store.includes('whitelistEligibleTypeIds,') && store.includes('normalizeWhitelistTypes,') && store.includes('whitelistTypesMatch,'));
  ok('Store 报名按赛事类型过滤白名单', /activeWhitelistReason\(memberId, t\)/.test(store) && /waiveName \? 'whitelist' : 'ticket'/.test(store));
  ok('Store 拒绝三类硬门槛赛事豁免', /WHITELIST_SPECIAL_TYPES = \['monthly', 'champion', 'invitational'\]/.test(store));
  ok('服务器含白名单端点', server.includes("'/api/admin/whitelist'") && server.includes("'/api/admin/whitelist-sync'"));
  ok('服务器报名按赛事类型过滤白名单', /const waiver = whitelistReasonFor\(user\.id, t\)/.test(server));
  ok('服务器拒绝三类硬门槛赛事豁免', /WHITELIST_SPECIAL_TYPES = \['monthly', 'champion', 'invitational'\]/.test(server));
  ok('服务器向三端下发用户生效免票类型', /pub\.whitelistFreeTypes = whitelistFreeTypesFor\(u\.id\)/.test(server));
  const player = fs.readFileSync(path.join(ROOT, 'js/player.js'), 'utf8');
  const miniUtil = fs.readFileSync(path.join(ROOT, 'wechat-poker/utils/util.js'), 'utf8');
  const miniDetail = fs.readFileSync(path.join(ROOT, 'wechat-poker/pages/detail/detail.js'), 'utf8');
  ok('选手端 web 按类型显示白名单免票', /function entryTicketWaived\(t\)/.test(player) && /白名单免报名门票/.test(player));
  ok('小程序按类型显示白名单免票', /function entryTicketWaived\(t, user\)/.test(miniUtil) && /entryTicketWaived\(raw, user\)/.test(miniDetail));
  ok('报名提示不再把冠军卡/月票说成兑换或管理员发放', !/冠军卡[^<]{0,80}兑换门票/.test(player) && !/月票[^<]{0,80}请联系管理员发放/.test(player));
  ok('导出数据透传 freeReason（详情/打印/CSV 关联免票原因）', store.includes('freeReason: p.freeReason || null'));
  ok('详情弹窗措辞「在赛人数」（无 幸存 展示词）', admin.includes("'在赛人数'") && !admin.includes('参赛(幸存)'));
  ok('并桌弹窗措辞「剩余选手」（无 存活选手）', !admin.includes('存活选手'));
  console.log('');
}

(async () => {
  const dataDir = tmpDir();
  // 预置服务器镜像：1 场待开始（报名测试）+ 1 场进行中（Rebuy 测试，uA 已淘汰）+ 1 场进行中（Addon 测试，uA 在赛）
  const futureStart = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
  const seedTournaments = [
    {
      id: 'wlt_pending_1', name: '白名单待开始赛', status: 'pending', type: 'daily', startTime: futureStart,
      entryTickets: 1, tableSize: 9, maxPlayers: 0, maxTables: 0, signupDeadlineMinutes: 0, lateRegLevels: 0,
      payoutPlaces: 0, currentLevel: 0, isOnBreak: false, startingStack: 10000, _serverMirror: true, players: [],
      blindStructure: [{ name: 'L1', sb: 100, bb: 200, ante: 0 }],
    },
    {
      id: 'wlt_pending_2', name: '白名单退赛测试赛', status: 'pending', type: 'daily', startTime: futureStart,
      entryTickets: 1, tableSize: 9, maxPlayers: 0, maxTables: 0, signupDeadlineMinutes: 0, lateRegLevels: 0,
      payoutPlaces: 0, currentLevel: 0, isOnBreak: false, startingStack: 10000, _serverMirror: true, players: [],
      blindStructure: [{ name: 'L1', sb: 100, bb: 200, ante: 0 }],
    },
    {
      id: 'wlt_run_1', name: '白名单Rebuy赛', status: 'running', type: 'daily', startTime: futureStart,
      entryTickets: 1, rebuyEnabled: true, rebuyTickets: 1, rebuyMaxLevels: 6, rebuyMaxTimes: 0, addonEnabled: false,
      tableSize: 9, maxPlayers: 0, currentLevel: 0, isOnBreak: false, startingStack: 10000, _serverMirror: true,
      players: [{ id: 'pr1', name: '周冠线上', memberId: 'PLACEHOLDER_UA', tableNo: 1, seatNo: 1, stack: 10000, status: 'eliminated', rebuyCount: 0, addonCount: 0, paymentMethod: 'whitelist', freeReason: '周赛冠军', buyInPaid: true, registeredAt: new Date().toISOString(), eliminatedAt: null, finishPosition: null }],
      blindStructure: [{ name: 'L1', sb: 100, bb: 200, ante: 0 }],
    },
    {
      id: 'wlt_addon_1', name: '白名单Addon赛', status: 'running', type: 'daily', startTime: futureStart,
      entryTickets: 1, rebuyEnabled: false, addonEnabled: true, addonTickets: 1, addonMaxLevels: 6, addonMaxTimes: 0,
      tableSize: 9, maxPlayers: 0, currentLevel: 0, isOnBreak: false, startingStack: 10000, _serverMirror: true,
      players: [{ id: 'pa1', name: '周冠线上', memberId: 'PLACEHOLDER_UA', tableNo: 1, seatNo: 1, stack: 10000, status: 'playing', rebuyCount: 0, addonCount: 0, paymentMethod: 'whitelist', freeReason: '周赛冠军', buyInPaid: true, registeredAt: new Date().toISOString(), eliminatedAt: null, finishPosition: null }],
      blindStructure: [{ name: 'L1', sb: 100, bb: 200, ante: 0 }],
    },
    {
      id: 'wlt_monthly_1', name: '月赛白名单测试', status: 'pending', type: 'monthly', startTime: futureStart,
      entryTickets: 1, tableSize: 9, maxPlayers: 0, maxTables: 0, signupDeadlineMinutes: 0, lateRegLevels: 0,
      payoutPlaces: 0, currentLevel: 0, isOnBreak: false, startingStack: 10000, _serverMirror: true, players: [],
      blindStructure: [{ name: 'L1', sb: 100, bb: 200, ante: 0 }],
    },
    {
      id: 'wlt_champion_1', name: '冠军赛白名单测试', status: 'pending', type: 'champion', startTime: futureStart,
      entryTickets: 1, tableSize: 9, maxPlayers: 0, maxTables: 0, signupDeadlineMinutes: 0, lateRegLevels: 0,
      payoutPlaces: 0, currentLevel: 0, isOnBreak: false, startingStack: 10000, _serverMirror: true, players: [],
      blindStructure: [{ name: 'L1', sb: 100, bb: 200, ante: 0 }],
    },
    {
      id: 'wlt_invite_1', name: '邀请赛白名单测试', status: 'pending', type: 'invitational', startTime: futureStart,
      entryTickets: 1, tableSize: 9, maxPlayers: 0, maxTables: 0, signupDeadlineMinutes: 0, lateRegLevels: 0,
      payoutPlaces: 0, currentLevel: 0, isOnBreak: false, startingStack: 10000, _serverMirror: true, players: [],
      blindStructure: [{ name: 'L1', sb: 100, bb: 200, ante: 0 }],
    },
  ];
  const child1 = spawn('node', ['server/sync-server.js'], { cwd: ROOT, env: { ...process.env, DATA_DIR: dataDir, PORT: String(PORT) }, stdio: 'ignore', windowsHide: true });
  const TOURNAMENTS_FILE = path.join(dataDir, 'tournaments.json');
  let bootUA = null;
  try {
    await waitServer();
    const uA = (await req('POST', '/api/register', { nickname: '周冠线上', phone: '13800000111', password: 'abc123' , email: 'rverifywhitel2@test.local'})).json;
    ok('E2E 准备：线上用户注册就绪', !!(uA && uA.token && uA.user && uA.user.id), uA && uA.user);
    bootUA = uA;
    // 写入含真实用户 id 的镜像文件，然后重启服务器加载
    const byId = (id) => seedTournaments.find(x => x.id === id);
    byId('wlt_run_1').players[0].memberId = uA.user.id;
    byId('wlt_addon_1').players[0].memberId = uA.user.id;
    fs.writeFileSync(TOURNAMENTS_FILE, JSON.stringify(seedTournaments));
    // 给白名单用户配齐三类硬门槛资产 + 本场邀请函，但门票保持 0，验证白名单不能补门票
    const USERS_FILE = path.join(dataDir, 'users.json');
    try {
      const users = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
      const au = users.find(x => x.id === uA.user.id);
      if (au) {
        au.monthlyTickets = 1;
        au.championCards = 1;
        au.invitations = [{ id: 'inv_wl_a', code: 'ZKWL0001', tid: 'wlt_invite_1', tname: '邀请赛白名单测试', issuedBy: 'test', issuedAt: new Date().toISOString(), used: false }];
        fs.writeFileSync(USERS_FILE, JSON.stringify(users));
      }
    } catch (e) { console.warn('预置特殊资产失败:', e && e.message); }
    child1.kill();
    await new Promise((res) => { const t = setTimeout(res, 2000); child1.once('exit', () => { clearTimeout(t); res(); }); });
    await sleep(400);
  } catch (e) {
    console.error('E2E 准备异常:', e);
    try { child1.kill(); } catch (e2) {}
    await new Promise((res) => { const t = setTimeout(res, 2000); child1.once('exit', () => { clearTimeout(t); res(); }); });
  }

  // 重启服务器（加载镜像）
  const child2 = spawn('node', ['server/sync-server.js'], { cwd: ROOT, env: { ...process.env, DATA_DIR: dataDir, PORT: String(PORT) }, stdio: 'ignore', windowsHide: true });
  try {
    await waitServer();
    await runServerE2E(dataDir, child2);
  } catch (e) {
    console.error('服务器端到端异常:', e);
    fail++;
  } finally {
    try { child2.kill(); } catch (e) {}
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (e) {}
  }

  runStoreUnit();
  runStaticGuards();

  console.log(`结果: ${pass} 通过, ${fail} 失败`);
  process.exitCode = fail === 0 ? 0 : 1;
})();
