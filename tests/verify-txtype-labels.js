// 校验：admin.js 所有 txTypeMap/txTypeMap2/txTypeMap3 字面量 与 player.js 的 txTypeMap
//       必须包含全部 14 个规范流水类型键；缺失任一键会导致该类型在屏显/导出上标签不一致。
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');

let pass = 0, fail = 0;
const fails = [];
function ok(cond, msg) { if (cond) { pass++; } else { fail++; fails.push(msg); } }
function read(rel) { return fs.readFileSync(path.join(ROOT, rel), 'utf8'); }

const adminSrc = read('js/admin.js');
const playerSrc = read('js/player.js');

// 规范流水类型键（与 server logOperation / MEMORY 流水类型总结一致）
const KEYS = [
  'recharge', 'ticket_issue', 'ticket_deduct', 'monthly_ticket_issue', 'monthly_ticket_deduct',
  'signup', 'refund', 'ticket_use', 'ticket_refund', 'rebuy', 'addon',
  'ticket_exchange', 'ticket_award', 'monthly_ticket_award',
  'champion_card_award', 'champion_card_use', 'points_award',
  'invitation_issue', 'invitation_use', 'invitation_refund',
];

// 提取每个 map 字面量体：
//  - admin 已收敛为单一权威常量 GLOBAL_TX_LABELS（txTypeMap/txTypeMap2/txTypeMap3 均为其别名）
//  - player.js 保留独立 txTypeMap
function mapsOf(src) {
  const out = [];
  const re = /const (?:txTypeMap\d*|GLOBAL_TX_LABELS|TX_LABELS)\s*=\s*\{([\s\S]*?)\};/g;
  let m;
  while ((m = re.exec(src)) !== null) out.push(m[1]);
  return out;
}

function hasKey(body, key) { return new RegExp('\\b' + key + '\\s*:').test(body); }

const adminMaps = mapsOf(adminSrc);
ok(adminMaps.length >= 1, `admin.js 应至少存在 1 个流水类型 map（实际 ${adminMaps.length}）`);
adminMaps.forEach((body, i) => {
  const missing = KEYS.filter(k => !hasKey(body, k));
  ok(missing.length === 0, `admin.js 第 ${i + 1} 个 txTypeMap 缺失键: ${missing.join(', ') || '无'}`);
});

const playerMaps = mapsOf(playerSrc);
ok(playerMaps.length >= 1, `player.js 应存在流水类型 map（实际 ${playerMaps.length}）`);
playerMaps.forEach((body, i) => {
  const missing = KEYS.filter(k => !hasKey(body, k));
  ok(missing.length === 0, `player.js 第 ${i + 1} 个 txTypeMap 缺失键: ${missing.join(', ') || '无'}`);
});

// 反向：屏显/导出用法必须是 map 查表，不得直接裸用原始 type 作展示（兜底已用 || type，这里仅统计 map 数量覆盖）
ok((adminSrc.match(/txTypeMap\d*\[/g) || []).length >= 1, 'admin.js 应使用 txTypeMap 查表渲染流水类型');

// 微信小程序端：必须使用共享标签表 wechat-poker/utils/txlabels.js，且文案与电脑端逐字一致
// （曾经小程序内联两份映射，漏键导致「我的流水」直接显示英文 type，如 ticket_issue）
const miniSrc = read('wechat-poker/utils/txlabels.js');
const miniMaps = mapsOf(miniSrc);
ok(miniMaps.length === 1, `小程序 utils/txlabels.js 应恰好一份标签表（实际 ${miniMaps.length}）`);
miniMaps.forEach((body) => {
  const missing = KEYS.filter(k => !hasKey(body, k));
  ok(missing.length === 0, `小程序 utils/txlabels.js 缺失键: ${missing.join(', ') || '无'}`);
});

// 小程序页面不得再内联流水标签表（一律引用 utils/txlabels.js）
['pages/mine/mine.js', 'pages/history/history.js', 'pages/detail/detail.js'].forEach((rel) => {
  let src = '';
  try { src = read(rel); } catch (e) { return; }
  ok(!/const\s+TX_LABELS\s*=/.test(src), `${rel} 不应内联 TX_LABELS（应引用 utils/txlabels.js）`);
});

// 值一致性：同名键文案必须与电脑端权威表完全相同
function pairsOf(body) {
  const out = {};
  const re = /([a-z_]+)\s*:\s*'([^']*)'/g;
  let x;
  while ((x = re.exec(body))) out[x[1]] = x[2];
  return out;
}
const adminTab = pairsOf(adminMaps.find(b => /recharge\s*:/.test(b)) || adminMaps[0] || '');
const miniTab = pairsOf(miniMaps[0] || '');
const diff = Object.keys(adminTab)
  .filter(k => miniTab[k] !== adminTab[k])
  .map(k => `${k}: 电脑端「${adminTab[k]}」≠ 小程序「${miniTab[k] || '缺'}」`);
ok(diff.length === 0, '小程序流水文案与电脑端逐字一致' + (diff.length ? ' → ' + diff.join('; ') : ''));

console.log(`\n结果: ${pass} 通过, ${fail} 失败`);
if (fail) {
  console.log('失败项:');
  fails.forEach(f => console.log('  - ' + f));
  process.exit(1);
} else {
  console.log('流水标签三端同源 ✅');
}
