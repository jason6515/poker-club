'use strict';
/**
 * 小程序「我的」页 · 门店收起/切换 运行时验证（离线，不连网）
 * ------------------------------------------------------------
 * 用桩替换 utils/*，以双门店数据驱动 mine.js 的 load()/pickStore()，
 * 验证：① 默认展示「当前门店」（记忆 → 总店 → 第一家）；② 只为当前门店渲染一行；
 *      ③ 切店持久化并重新请求服务端；④ 充值/兑换默认选中当前门店。
 */
const path = require('path');
const MP = path.resolve(__dirname, '..', 'wechat-poker');
const resolve = (rel) => require.resolve(path.join(MP, rel));

let pass = 0, fail = 0;
function ok(cond, name, extra) {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (extra !== undefined ? '  → ' + JSON.stringify(extra) : '')); }
}

// ---------- 桩：utils ----------
const storesCfg = [
  { id: 'store_main', name: '智竞俱乐部（总店）', isMain: true },
  { id: 'store_b', name: '城东店', isMain: false },
];
let mePayload = null;
let meCalls = 0;
const storage = {};

const stub = (rel, exports) => {
  const f = resolve(rel);
  require.cache[f] = { id: f, filename: f, loaded: true, exports };
};
stub('utils/request.js', {
  request: async (p) => {
    if (String(p).indexOf('/api/tournaments') >= 0) return { tournaments: [] };
    // 注意：mine.js 的 load() 走 request('/api/me?token=…')，不是 userRequest
    if (String(p).indexOf('/api/me') >= 0) { meCalls++; return { user: mePayload }; }
    return { user: mePayload };
  },
  userRequest: async (p) => {
    if (String(p).indexOf('/api/config') >= 0) return { recharge: true, stores: storesCfg };
    if (String(p).indexOf('/api/me') >= 0) { meCalls++; return { user: mePayload }; }
    return {};
  },
  toastError: () => {},
});
stub('utils/session.js', { getUserToken: () => 'tok', setUser() {}, clearUser() {} });
stub('utils/sync.js', { on: () => (() => {}) });
stub('utils/util.js', { fmtDateTime: () => '', fmtDate: () => '', makeReloader: () => (() => {}) });
stub('utils/ui.js', { applySheet() {}, restoreTabBar() {} });
stub('utils/txlabels.js', { txLabel: (x) => x });

// ---------- 桩：wx / App / Page ----------
const toasts = [];
global.wx = {
  getStorageSync: (k) => (storage[k] === undefined ? '' : storage[k]),
  setStorageSync: (k, v) => { storage[k] = v; },
  removeStorageSync: (k) => { delete storage[k]; },
  showToast: (o) => toasts.push(o && o.title),
  showModal: () => {}, showLoading: () => {}, hideLoading: () => {},
  stopPullDownRefresh: () => {}, reLaunch: () => {}, navigateTo: () => {}, switchTab: () => {},
};
global.getApp = () => ({ globalData: {}, maybeShowNotice: () => Promise.resolve(null) });

let pageObj = null;
global.Page = (o) => { pageObj = o; };
require(path.join(MP, 'pages/mine/mine.js'));
if (!pageObj) { console.error('无法加载 mine.js 页面对象'); process.exit(1); }

// 让 this.data / this.setData 可用（模拟小程序 Page 实例）
pageObj.setData = function (patch) { Object.assign(this.data, patch); };

const mkUser = () => ({
  id: 'u1', nickname: '测试选手', phone: '13800000000', createdAt: '2026-01-01T00:00:00Z',
  weekTicket: 2, monthlyTickets: 1, championCards: 0, invitations: [],
  transactions: [], stats: { lifetime: {}, season: {} }, emailNotify: {},
  storeAssetList: [
    { storeId: 'store_main', storeName: '智竞俱乐部（总店）', balance: 100, ticket: 3, isMain: true },
    { storeId: 'store_b', storeName: '城东店', balance: 50, ticket: 1, isMain: false },
  ],
});

(async () => {
  console.log('\n== ① 默认当前门店 = 总店（无本地记忆） ==');
  delete storage.club_player_store;
  mePayload = mkUser();
  await pageObj.load();
  ok(pageObj.data.storeAssets.length === 2, '加载到 2 家门店', pageObj.data.storeAssets.length);
  ok(pageObj.data.multiStore === true, 'multiStore = true（显示「切换门店」入口）', pageObj.data.multiStore);
  ok(pageObj.data.currentStore && pageObj.data.currentStore.storeId === 'store_main', '当前门店回落总店', pageObj.data.currentStore && pageObj.data.currentStore.storeId);
  ok(pageObj.data.currentStore && pageObj.data.currentStore.balance === 100, '当前门店余额=100（本店值）', pageObj.data.currentStore && pageObj.data.currentStore.balance);
  ok(pageObj.data.rechargeStoreIndex === 0, '充值下拉默认选中当前门店(总店)', pageObj.data.rechargeStoreIndex);
  ok(pageObj.data.exchangeStoreIndex === 0, '兑换下拉默认选中当前门店(总店)', pageObj.data.exchangeStoreIndex);
  ok(pageObj.data.exchangeBalance === 100, '兑换可用余额=当前门店余额 100', pageObj.data.exchangeBalance);

  console.log('\n== ② 切店：持久化 + 重新请求服务端 ==');
  const before = meCalls;
  await pageObj.pickStore({ currentTarget: { dataset: { id: 'store_b' } } });
  ok(storage.club_player_store === 'store_b', '切店已写入本地记忆（poker_player_store）', storage.club_player_store);
  ok(meCalls > before, '切店触发了重新请求 /api/me（不复用旧缓存）', { before, after: meCalls });
  ok(pageObj.data.currentStore && pageObj.data.currentStore.storeId === 'store_b', '当前门店已切换为城东店', pageObj.data.currentStore && pageObj.data.currentStore.storeId);
  ok(pageObj.data.currentStore && pageObj.data.currentStore.balance === 50, '切换后展示城东店余额 50（非总店 100）', pageObj.data.currentStore && pageObj.data.currentStore.balance);
  ok(pageObj.data.exchangeStoreIndex === 1, '兑换下拉随之默认选中城东店', pageObj.data.exchangeStoreIndex);
  ok(pageObj.data.showStorePicker === false, '选店后弹层自动关闭', pageObj.data.showStorePicker);
  ok(toasts.some(t => String(t).indexOf('城东店') >= 0), '切换后有门店名提示', toasts);

  console.log('\n== ③ 本地记忆优先（重新进入页面仍记住） ==');
  await pageObj.load();
  ok(pageObj.data.currentStore && pageObj.data.currentStore.storeId === 'store_b', '再次加载仍定位在城东店（记忆生效）', pageObj.data.currentStore && pageObj.data.currentStore.storeId);

  console.log('\n== ④ 记忆失效时回落总店（门店被删/停用） ==');
  storage.club_player_store = 'store_gone';
  await pageObj.load();
  ok(pageObj.data.currentStore && pageObj.data.currentStore.storeId === 'store_main', '失效记忆回落总店', pageObj.data.currentStore && pageObj.data.currentStore.storeId);

  console.log('\n== ⑤ 单门店时不显示切换入口 ==');
  delete storage.club_player_store;
  mePayload = Object.assign(mkUser(), { storeAssetList: [{ storeId: 'store_main', storeName: '智竞俱乐部（总店）', balance: 10, ticket: 0, isMain: true }] });
  await pageObj.load();
  ok(pageObj.data.multiStore === false, '单门店 multiStore = false（不渲染「切换门店」）', pageObj.data.multiStore);
  ok(pageObj.data.currentStore && pageObj.data.currentStore.storeId === 'store_main', '单门店当前门店=该店', pageObj.data.currentStore && pageObj.data.currentStore.storeId);
  toasts.length = 0;
  pageObj.openStorePicker();
  ok(toasts.some(t => String(t).indexOf('只有一家门店') >= 0), '单门店点切换给出友好提示', toasts);

  console.log('\n== ⑥ 门店资产为空时不崩（无门店） ==');
  mePayload = Object.assign(mkUser(), { storeAssetList: [] });
  await pageObj.load();
  ok(pageObj.data.currentStore === null, '无门店时 currentStore = null（渲染「暂无门店」）', pageObj.data.currentStore);
  ok(pageObj.data.multiStore === false, '无门店时 multiStore = false', pageObj.data.multiStore);

  console.log('\n== 结果：' + pass + ' 通过 / ' + fail + ' 失败 ==');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
