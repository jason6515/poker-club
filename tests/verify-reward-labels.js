/**
 * 奖励文案一致性静态回归测试（无需启动服务器）
 *
 * 背景：曾出现大屏把管理后台设置的「奖励门票」自行显示为「参赛券」的问题。
 * 规则：管理后台是唯一文案基准，大屏与选手端只能原样跟随，不得自行改名。
 * 本测试通过静态扫描源码固化该规则，防止未来回归。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
let pass = 0, fail = 0;

function ok(cond, name, detail) {
  if (cond) { pass++; console.log('  \u2713 ' + name); }
  else { fail++; console.log('  \u2717 ' + name + (detail ? '\n      ' + detail : '')); }
}

function read(rel) {
  const p = path.join(ROOT, rel);
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
}

// 参与文案一致性检查的所有用户可见文件
const FILES = [
  'js/admin.js', 'js/screen.js', 'js/player.js', 'js/store.js',
  'index.html', 'screen.html', 'player.html', 'screen-preview.html',
  'server/sync-server.js',
];

console.log('=== 奖励文案一致性（后台为唯一基准，其他端只跟随） ===');

// 1) 禁用别名：任何端都不得把后台的奖励品改名
const FORBIDDEN = ['参赛券', '入场券', '比赛券', '门票券', '代金券', '奖金券'];
const offenders = [];
for (const rel of FILES) {
  const src = read(rel);
  if (src === null) continue;
  const lines = src.split('\n');
  lines.forEach((line, i) => {
    for (const word of FORBIDDEN) {
      if (line.includes(word)) offenders.push(`${rel}:${i + 1} 出现禁用别名「${word}」`);
    }
  });
}
ok(offenders.length === 0, '全端无奖励品别名（不得把后台文案改名）', offenders.join('\n      '));

// 2) 管理后台基准文案：奖励圈配置表头
const admin = read('js/admin.js');
ok(!!admin, 'js/admin.js 可读');
if (admin) {
  ok(admin.includes('<th>奖励门票</th>'), '后台基准：奖励圈表头含「奖励门票」');
  ok(admin.includes('<th>月票</th>'), '后台基准：奖励圈表头含「月票」');
  ok(admin.includes('<th>奖励积分</th>'), '后台基准：奖励圈表头含「奖励积分」');
}

// 3) 大屏必须原样跟随后台文案
const screen = read('js/screen.js');
if (screen) {
  ok(/张奖励门票/.test(screen), '大屏跟随：奖励圈显示「张奖励门票」');
  ok(/张月票/.test(screen), '大屏跟随：奖励圈显示「张月票」');
  // 「奖励积分」不得降级为「积分」（后台基准为「奖励积分」）
  ok(/奖励积分/.test(screen), '大屏跟随：奖励圈显示「奖励积分」（非降级「积分」）');
}

// 4) 选手端必须原样跟随后台文案
const player = read('js/player.js');
if (player) {
  ok(player.includes('>奖励门票<'), '选手端跟随：历史详情标签「奖励门票」');
  ok(player.includes('>月票<'), '选手端跟随：历史详情标签「月票」');
  ok(player.includes('>奖励积分<'), '选手端跟随：历史详情标签「奖励积分」');
  // 赛事详情页表头也必须用完整基准文案（不得降级为「门票/积分」）
  ok(player.includes('<th style="padding:6px 8px;text-align:center;">奖励门票</th>'), '选手端赛事详情表头用「奖励门票」');
  ok(player.includes('<th style="padding:6px 8px;text-align:center;">奖励积分</th>'), '选手端赛事详情表头用「奖励积分」');
}

// 4b) 任何端都不得把奖励表头基准文案降级显示（"奖励门票"→"门票"、"奖励积分"→"积分"）
// 仅在「奖励圈表头 <th>」语境下判定，避免误伤其他语义的「门票/积分」文本。
console.log('=== 禁止降级显示后台基准文案（仅奖励圈表头语境） ===');
const DOWNGRADE = [
  { word: '<th style="padding:6px 8px;text-align:center;">门票</th>', ctx: '奖励圈表头降级为「门票」(应为奖励门票)' },
  { word: '<th style="padding:6px 8px;text-align:center;">积分</th>', ctx: '奖励圈表头降级为「积分」(应为奖励积分)' },
];
const downgrade = [];
for (const rel of ['js/admin.js', 'js/screen.js', 'js/player.js']) {
  const src = read(rel);
  if (src === null) continue;
  for (const d of DOWNGRADE) {
    if (src.includes(d.word)) downgrade.push(`${rel} 降级显示「${d.word}」- ${d.ctx}`);
  }
}
ok(downgrade.length === 0, '无端降级显示基准文案（奖励圈表头 门票/积分 应为 奖励门票/奖励积分）', downgrade.join('\n      '));

// 5) 自定义奖励项：后台可新增任意名称的奖励列，大屏 / 选手端都必须原名透传
console.log('=== 自定义奖励项透传（后台新增的奖励列必须三端可见） ===');
ok(!!admin && admin.includes('customRewards'), '后台读写 customRewards');
ok(!!screen && screen.includes('customRewards'), '大屏渲染 customRewards');
ok(!!player && player.includes('customRewards'), '选手端赛事详情渲染 customRewards');
ok(!!player && player.includes('cash.custom'), '选手端历史战绩渲染 cash.custom（含排名列表）');
const server = read('server/sync-server.js');
ok(!!server && server.includes('customRewards'), '服务器发奖与历史快照包含 customRewards');

// 6) 三端读取的奖励字段集合必须一致（缺一个就代表某端漏显示）
console.log('=== 奖励字段三端覆盖 ===');
const REWARD_FIELDS = ['payoutTickets', 'payoutMonthlyTickets', 'payoutPoints', 'customRewards'];
for (const field of REWARD_FIELDS) {
  const missing = [];
  if (admin && !admin.includes(field)) missing.push('admin');
  if (screen && !screen.includes(field)) missing.push('screen');
  if (server && !server.includes(field)) missing.push('server');
  ok(missing.length === 0, `字段 ${field} 在后台/大屏/服务器均被处理`, missing.length ? '缺失：' + missing.join(', ') : '');
}

console.log('');
console.log('=== 数据源级回归（复制比赛不得丢失奖励字段 / 大屏口径与后台一致） ===');

// 7) Store.duplicateTournament 必须保留全部奖励字段（曾漏拷贝 payoutMonthlyTickets / customRewards）
function testDuplicateKeepsRewards() {
  // store.js 是 IIFE + 顶层 const（无 module.exports），必须像浏览器那样用 vm 沙箱加载
  try {
    const vm = require('vm');
    const mem = {};
    const mockLocalStorage = {
      getItem: k => (k in mem ? mem[k] : null),
      setItem: (k, v) => { mem[k] = String(v); },
      removeItem: k => { delete mem[k]; },
    };
    const mockWindow = { addEventListener() {}, dispatchEvent() {}, location: { origin: 'http://x', protocol: 'http:' } };
    const sandbox = {
      localStorage: mockLocalStorage, window: mockWindow,
      document: { addEventListener() {}, getElementById: () => null, querySelectorAll: () => [] },
      BroadcastChannel: class { postMessage() {} close() {} },
      WebSocket: class { constructor() {} send() {} close() {} },
      console, setTimeout, clearTimeout, setInterval, clearInterval,
      Math, Date, JSON, Object, Array, String, Number, parseInt, parseFloat,
      isNaN, Promise, Error, RegExp, Symbol, Map, Set,
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    const load = f => vm.runInContext(fs.readFileSync(path.join(ROOT, f), 'utf8'), sandbox, { filename: f });
    load('js/blinds.js');
    load('js/store.js');
    // vm 中顶层 const 不会挂成属性，需显式暴露
    vm.runInContext('this.Store = Store;', sandbox);
    const Store = sandbox.Store;
    if (!Store) return 'vm 未能暴露 Store';
    // duplicateTournament(id) 内部走 getTournament，必须先把源赛事真正落库
    const created = Store.createTournament({
      name: '源比赛', status: 'pending', startingStack: 10000, tableSize: 9,
      entryTickets: 1, rebuyTickets: 1, addonTickets: 1, maxPlayers: 9, maxTables: 1,
      payoutPlaces: 3,
      payoutTickets: [2, 1, 1],
      payoutMonthlyTickets: [1, 1, 0],
      payoutPoints: [10, 5, 3],
      customRewards: [{ id: 'cr1', name: '奖杯', values: [1, 1, 0] }],
    });
    if (!created || !created.id) return 'Store.createTournament 未返回赛事';
    const src = Store.getTournament(created.id);
    if (!src) return '源赛事未能读回';
    if (typeof Store.duplicateTournament !== 'function') return 'Store.duplicateTournament 不存在';
    const dup = Store.duplicateTournament(src.id);
    if (!dup) return 'Store.duplicateTournament 返回空';
    const miss = [];
    if (JSON.stringify(dup.payoutTickets) !== JSON.stringify(src.payoutTickets)) miss.push('payoutTickets');
    if (JSON.stringify(dup.payoutMonthlyTickets) !== JSON.stringify(src.payoutMonthlyTickets)) miss.push('payoutMonthlyTickets');
    if (JSON.stringify(dup.payoutPoints) !== JSON.stringify(src.payoutPoints)) miss.push('payoutPoints');
    if (JSON.stringify(dup.customRewards) !== JSON.stringify(src.customRewards)) miss.push('customRewards');
    if (dup.payoutPlaces !== src.payoutPlaces) miss.push('payoutPlaces');
    return miss.length ? '复制后丢失字段: ' + miss.join(',') : true;
  } catch (e) {
    return '加载 store.js 失败: ' + e.message;
  }
}
const dupRes = testDuplicateKeepsRewards();
ok(dupRes === true, '复制比赛保留全部奖励字段（月票/自定义不丢失）', dupRes === true ? '' : String(dupRes));

// 8) 大屏 footerITM 以 payoutPlaces 为基准（源码逻辑核对，避免奖金口径 stats.inMoney 错位）
const screenSrc = screen;
if (screenSrc) {
  // 必须存在以 t.payoutPlaces 为优先的口径判断，而非直接 stats.inMoney
  const usesPayoutPlaces = /t\.payoutPlaces\s*\|\|\s*0/.test(screenSrc) && /itmCount/.test(screenSrc) && /footerITM/.test(screenSrc);
  ok(usesPayoutPlaces, '大屏 footerITM 以后台 payoutPlaces 为基准（非奖金口径）');
  // renderRewardInfo 不得用 if(!places) 直接整段隐藏（否则仅自定义奖励时不显示）
  const stillHidesOnNoPlaces = /if\s*\(\s*!\s*places\s*\)\s*\{[^}]*未设置奖励圈/.test(screenSrc);
  ok(!stillHidesOnNoPlaces, '大屏 renderRewardInfo 不因 payoutPlaces=0 整段隐藏（自定义奖励仍可见）');
}

console.log('');
console.log(`结果: ${pass} 通过, ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
