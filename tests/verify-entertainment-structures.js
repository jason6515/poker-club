/**
 * 娱乐赛结构库守卫
 * 验证：18 种边游戏玩法结构完整性与参数合理性（全部 25 级）、纯票制无现金文案、
 *       三端类型标签一致、起始筹码可按赛事调整、建赛表单与结构联动。
 *
 * 运行: node tests/verify-entertainment-structures.js
 */

const path = require('path');
const fs = require('fs');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const blinds = require(path.join(ROOT, 'js', 'blinds.js'));
const { BLIND_STRUCTURES, ENTERTAINMENT_STRUCTURES, ENTERTAINMENT_CATEGORIES, getStructure } = blinds;

let passed = 0, failed = 0;
function ok(name, cond, extra) {
  if (cond) { passed++; console.log('  ✓ ' + name); }
  else { failed++; console.log('  ✗ ' + name + (extra !== undefined ? ' → ' + JSON.stringify(extra) : '')); }
}

const ENT_KEYS = Object.keys(ENTERTAINMENT_STRUCTURES);
const CASH_WORDS = /赏金|罚金|投币|启动金|罚款|现金|人民币|¥/;

console.log('\n===== A. 娱乐赛结构库完整性 =====');

ok('娱乐赛结构共 18 种（PDF 14 主玩法 + 3 冷门 + 赏金猎人）', ENT_KEYS.length === 18, { count: ENT_KEYS.length });
ok('所有娱乐赛 key 均以 entertainment_ 开头', ENT_KEYS.every(k => k.startsWith('entertainment_')));
ok('大类定义共 5 类', Object.keys(ENTERTAINMENT_CATEGORIES).length === 5);
ok('每个结构的大类归属有效', ENT_KEYS.every(k => !!ENTERTAINMENT_CATEGORIES[ENTERTAINMENT_STRUCTURES[k].category]),
  ENT_KEYS.filter(k => !ENTERTAINMENT_CATEGORIES[ENTERTAINMENT_STRUCTURES[k].category]));
ok('5 个大类均有玩法（无空分组）', Object.keys(ENTERTAINMENT_CATEGORIES)
  .every(cat => ENT_KEYS.some(k => ENTERTAINMENT_STRUCTURES[k].category === cat)));

const missingFields = ENT_KEYS.filter(k => {
  const s = ENTERTAINMENT_STRUCTURES[k];
  return !s.name || !s.startingStack || !Array.isArray(s.levels) || !s.mechanic || !s.suggested;
});
ok('每个结构字段齐全（name/startingStack/levels/mechanic/suggested）', missingFields.length === 0, missingFields);

const badLevels = ENT_KEYS.filter(k => ENTERTAINMENT_STRUCTURES[k].levels.length !== 25);
ok('每套娱乐赛恰好 25 级（与正规赛一致，满足深盲节奏）', badLevels.length === 0,
  badLevels.map(k => k + ':' + ENTERTAINMENT_STRUCTURES[k].levels.length));

const badRatio = [];
ENT_KEYS.forEach(k => {
  ENTERTAINMENT_STRUCTURES[k].levels.forEach((lv, i) => {
    if (lv.sb !== Math.round(lv.bb / 2)) badRatio.push(k + '#' + (i + 1) + ' sb≠bb/2');
    if (!(lv.ante >= lv.bb)) badRatio.push(k + '#' + (i + 1) + ' ante<bb');
  });
});
ok('每级 sb = bb/2 且 ante ≥ bb（炸弹池 1.5 倍前注）', badRatio.length === 0, badRatio.slice(0, 5));

const notIncreasing = [];
ENT_KEYS.forEach(k => {
  const bbs = ENTERTAINMENT_STRUCTURES[k].levels.map(l => l.bb);
  for (let i = 1; i < bbs.length; i++) if (!(bbs[i] > bbs[i - 1])) notIncreasing.push(k + '#' + i);
});
ok('大盲逐级严格递增', notIncreasing.length === 0, notIncreasing.slice(0, 5));

// 2000→3000→4000→6000→8000→10000→20000→40000→60000→80000→100000（移除 5000/7000/9000/12000/16000 等生硬档）
const CANON_MID = [3000, 4000, 6000, 8000, 10000, 20000, 40000, 60000, 80000, 100000];
const canonMidBad = [];
Object.keys(ENTERTAINMENT_STRUCTURES).forEach(k => {
  const bbs = ENTERTAINMENT_STRUCTURES[k].levels.map(l => l.bb);
  const idx = bbs.indexOf(2000);
  if (idx < 0) { canonMidBad.push(k + ':缺2000'); return; }
  const after = bbs.slice(idx + 1, idx + 1 + CANON_MID.length);
  if (JSON.stringify(after) !== JSON.stringify(CANON_MID)) canonMidBad.push(k + ':2000后=' + after.join(','));
});
Object.keys(BLIND_STRUCTURES).forEach(k => {
  const bbs = BLIND_STRUCTURES[k].levels.map(l => l.bb);
  const idx = bbs.indexOf(2000);
  if (idx < 0) { canonMidBad.push('reg_' + k + ':缺2000'); return; }
  const after = bbs.slice(idx + 1, idx + 1 + CANON_MID.length);
  if (JSON.stringify(after) !== JSON.stringify(CANON_MID)) canonMidBad.push('reg_' + k + ':2000后=' + after.join(','));
});
ok('2000 之后严格圆整档位（3000/4000/6000/8000/10000/20000/40000/60000/80000/100000）', canonMidBad.length === 0,
  canonMidBad.slice(0, 6));

// SB 恒为整数万），杜绝 150000/300000/1500000 等含 5000 碎档；且整段单调递增
const wBad = [];
const checkWanTail = (levels, tag) => {
  const bbs = levels.map(l => l.bb);
  for (let i = 0; i < bbs.length; i++) {
    const v = bbs[i];
    if (v > 100000 && v % 200000 !== 0) wBad.push(`${tag}#${i + 1}: bb=${v}`);
  }
};
Object.keys(ENTERTAINMENT_STRUCTURES).forEach(k => checkWanTail(ENTERTAINMENT_STRUCTURES[k].levels, k));
Object.keys(BLIND_STRUCTURES).forEach(k => checkWanTail(BLIND_STRUCTURES[k].levels, k));
ok('万级以上盲注均为整数档（20万/40万/60万/…/100万/200万/400万…，无 5000 碎档）', wBad.length === 0,
  wBad.slice(0, 8));

const badStack = ENT_KEYS.filter(k => {
  const s = ENTERTAINMENT_STRUCTURES[k].startingStack;
  return !(s >= 30000 && s <= 100000);
});
ok('起始筹码均在 30000–100000 区间（第二十三轮起娱乐赛最低 3 万）', badStack.length === 0,
  badStack.map(k => k + ':' + ENTERTAINMENT_STRUCTURES[k].startingStack));
ok('起始筹码并非一刀切（存在多种取值）',
  new Set(ENT_KEYS.map(k => ENTERTAINMENT_STRUCTURES[k].startingStack)).size >= 6,
  { distinct: new Set(ENT_KEYS.map(k => ENTERTAINMENT_STRUCTURES[k].startingStack)).size });
// 盲注不可过低：首级大盲不得低于 200（100/200 起），末级足够高保证完赛
const lowBlind = ENT_KEYS.filter(k => {
  const lv = ENTERTAINMENT_STRUCTURES[k].levels;
  return !lv.length || lv[0].bb < 200 || lv[lv.length - 1].bb <= lv[0].bb * 100;
});
ok('首级大盲 ≥ 200（100/200 起，不再出现 50/100 低盲）', lowBlind.length === 0,
  lowBlind.map(k => k + ':首级' + ENTERTAINMENT_STRUCTURES[k].levels[0].bb));

// 三档换码单位：SB<1000 → 100 面额（含 500→600 过渡档）；
// 1000≤SB<10000 → 500 面额；SB≥10000 → 5000 面额
const tierUnitBad = [];
const checkTier = (levels, tag) => {
  levels.forEach((lv, i) => {
    const sb = lv.sb, u = sb < 1000 ? 100 : (sb < 10000 ? 500 : 5000);
    if (sb % u !== 0 || lv.bb !== sb * 2 || lv.ante % u !== 0) {
      tierUnitBad.push(`${tag}#${i + 1}: sb=${sb} u=${u} ante=${lv.ante}`);
    }
  });
};
Object.keys(ENTERTAINMENT_STRUCTURES).forEach(k => checkTier(ENTERTAINMENT_STRUCTURES[k].levels, k));
Object.keys(BLIND_STRUCTURES).forEach(k => checkTier(BLIND_STRUCTURES[k].levels, k));
ok('全表符合换码单位（SB<1000 用100 / <10000 用500 / ≥10000 用5000，ante 同单位）', tierUnitBad.length === 0,
  tierUnitBad.slice(0, 8));
// 500 之后必须出现 600 过渡档（避免 500/1000 → 1000/2000 直接跳档）
const no600 = [];
Object.keys(ENTERTAINMENT_STRUCTURES).forEach(k => {
  const sbs = ENTERTAINMENT_STRUCTURES[k].levels.map(l => l.sb);
  if (sbs.includes(500) && !sbs.includes(600)) no600.push(k);
});
Object.keys(BLIND_STRUCTURES).forEach(k => {
  const sbs = BLIND_STRUCTURES[k].levels.map(l => l.sb);
  if (sbs.includes(500) && !sbs.includes(600)) no600.push(k);
});
ok('盲注 500/1000 之后均有 600/1200 过渡档', no600.length === 0, no600);

const badDuration = ENT_KEYS.filter(k => {
  const s = ENTERTAINMENT_STRUCTURES[k].suggested;
  const eMin = s.earlyDuration / 60, lMin = s.lateDuration / 60;
  return !(eMin >= 4 && eMin <= 30 && lMin >= 4 && lMin <= 30) || !(s.lateLevelStart <= ENTERTAINMENT_STRUCTURES[k].levels.length);
});
ok('建议时长在 4–30 分钟且分界级别不超过总级别数', badDuration.length === 0, badDuration);
ok('建议时长并非一刀切（各玩法节奏不同）',
  new Set(ENT_KEYS.map(k => ENTERTAINMENT_STRUCTURES[k].suggested.earlyDuration)).size >= 5);

console.log('\n===== B. 纯票制：玩法说明无现金语境 =====');

const missingMech = ENT_KEYS.filter(k => {
  const m = ENTERTAINMENT_STRUCTURES[k].mechanic;
  return !m.pool || !m.cycle || !m.charge || !m.win;
});
ok('每个玩法的机制四要素齐全（池子/周期/计分/中奖）', missingMech.length === 0, missingMech);

const cashHits = [];
ENT_KEYS.forEach(k => {
  const m = ENTERTAINMENT_STRUCTURES[k].mechanic;
  Object.entries(m).forEach(([field, val]) => {
    if (typeof val === 'string' && CASH_WORDS.test(val)) cashHits.push(k + '.' + field + ': ' + val.slice(0, 40));
  });
});
ok('机制说明不含赏金/罚金/投币/启动金等现金语境词', cashHits.length === 0, cashHits);
ok('机制说明以门票 / 积分作为结算单位', ENT_KEYS.every(k => {
  const m = ENTERTAINMENT_STRUCTURES[k].mechanic;
  return /门票|积分|前注|底池|池子/.test((m.charge || '') + (m.win || '') + (m.pool || ''));
}));

console.log('\n===== C. 三端类型标签一致（跨端铁律） =====');

const adminSrc = fs.readFileSync(path.join(ROOT, 'js', 'admin.js'), 'utf8');
const screenSrc = fs.readFileSync(path.join(ROOT, 'js', 'screen.js'), 'utf8');
const playerSrc = fs.readFileSync(path.join(ROOT, 'js', 'player.js'), 'utf8');
const storeSrc = fs.readFileSync(path.join(ROOT, 'js', 'store.js'), 'utf8');
const serverSrc = fs.readFileSync(path.join(ROOT, 'server', 'sync-server.js'), 'utf8');

function extractLabels(src, varName) {
  const start = src.indexOf(varName);
  if (start < 0) return null;
  const braceStart = src.indexOf('{', start);
  let depth = 0, end = -1;
  for (let i = braceStart; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) { end = i; break; } }
  }
  if (end < 0) return null;
  const body = src.slice(braceStart + 1, end);
  const out = {};
  body.replace(/['"]?(entertainment_[a-z0-9_]+|daily|weekly|monthly)['"]?\s*:\s*['"]([^'"]+)['"]/g, (_, k, v) => { out[k] = v; return _; });
  return out;
}

const adminLabels = extractLabels(adminSrc, 'ADMIN_TOURNAMENT_TYPE_LABELS');
const screenLabels = extractLabels(screenSrc, 'TOURNAMENT_TYPE_LABELS');
const playerLabels = extractLabels(playerSrc, 'EVENT_TYPE_LABELS');

ok('三端标签表均可解析', !!(adminLabels && screenLabels && playerLabels));
const regularKeys = ['daily', 'weekly', 'monthly'];
ok('三端均含 3 个正规赛标签', [adminLabels, screenLabels, playerLabels]
  .every(L => L && regularKeys.every(k => !!L[k])));
ok('三端均含全部 18 个娱乐赛标签', [adminLabels, screenLabels, playerLabels]
  .every(L => L && ENT_KEYS.every(k => !!L[k])),
  {
    admin: ENT_KEYS.filter(k => !adminLabels || !adminLabels[k]),
    screen: ENT_KEYS.filter(k => !screenLabels || !screenLabels[k]),
    player: ENT_KEYS.filter(k => !playerLabels || !playerLabels[k]),
  });
ok('三端娱乐赛标签值完全一致（键与值均相同）', ENT_KEYS.every(k =>
  adminLabels[k] === screenLabels[k] && screenLabels[k] === playerLabels[k]),
  ENT_KEYS.filter(k => !(adminLabels[k] === screenLabels[k] && screenLabels[k] === playerLabels[k])));
ok('三端正规赛标签值一致', regularKeys.every(k =>
  adminLabels[k] === screenLabels[k] && screenLabels[k] === playerLabels[k]));
// 反向守卫：三端娱乐赛标签键不得多于/少于结构库（防增删玩法时残留）
const labelEntKeys = (L) => Object.keys(L || {}).filter(k => k.startsWith('entertainment_')).sort();
ok('三端娱乐赛标签键与结构 key 完全一致（无残留 / 无缺漏）',
  [adminLabels, screenLabels, playerLabels].every(L => {
    const lk = labelEntKeys(L);
    return lk.length === ENT_KEYS.length && ENT_KEYS.slice().sort().every((k, i) => lk[i] === k);
  }),
  {
    admin: labelEntKeys(adminLabels).filter(k => !ENT_KEYS.includes(k)).concat(ENT_KEYS.filter(k => !adminLabels || !(k in adminLabels))),
    screen: labelEntKeys(screenLabels).filter(k => !ENT_KEYS.includes(k)).concat(ENT_KEYS.filter(k => !screenLabels || !(k in screenLabels))),
    player: labelEntKeys(playerLabels).filter(k => !ENT_KEYS.includes(k)).concat(ENT_KEYS.filter(k => !playerLabels || !(k in playerLabels))),
  });
ok('每个娱乐赛标签均能路由到对应结构（getStructure 命中）', ENT_KEYS.every(k => !!getStructure(k)));

console.log('\n===== D. 建赛表单与结构联动（静态守卫） =====');

ok('表单含「起始筹码」输入框 ct_startingStack', /id="ct_startingStack"/.test(adminSrc));
ok('collectTournamentConfig 收集 startingStack', /startingStack:\s*Math\.max\(1,\s*parseInt\(stackInputEl/.test(adminSrc));
ok('表单含玩法说明容器 mechanicInfo', /id="mechanicInfo"/.test(adminSrc));
ok('存在 renderMechanicInfo 渲染玩法说明', /function renderMechanicInfo\(/.test(adminSrc));
ok('存在 applySuggestedDurations 套用建议时长', /function applySuggestedDurations\(/.test(adminSrc));
ok('结构下拉按大类分组（buildStructureOptionsHtml + optgroup）',
  /function buildStructureOptionsHtml\(/.test(adminSrc) && /<optgroup label=/.test(adminSrc));
ok('类型下拉动态生成（含全部娱乐赛玩法）', /function buildTournamentTypeOptionsHtml\(/.test(adminSrc));
ok('切换赛事类型时结构同步（prevType !== type，覆盖娱乐赛之间切换）',
  /if \(prevType !== type && sel\)/.test(adminSrc));
ok('默认结构为 T2万（不再固定 T3万）', /const defaultKey = isEntertainment \? type : 't20k'/.test(adminSrc));
ok('奖励预设按 entertainment 前缀泛化（不写死单个玩法）',
  /\} else if \(type\.startsWith\('entertainment'\)\)/.test(adminSrc));
ok('结构查询统一走 getStructure 入口', /const structure = getStructure\(key\);/.test(adminSrc));
ok('表单含预计总时长提示 durationEstimate', /id="durationEstimate"/.test(adminSrc));
ok('存在 updateEstimatedDuration 实时估算总时长', /function updateEstimatedDuration\(/.test(adminSrc));
ok('时长 / 分界级别输入变更时刷新估算', /oninput="updateEstimatedDuration\(\)"/.test(adminSrc)
  && /oninput="updateLateStartLabels\(\);updateEstimatedDuration\(\)"/.test(adminSrc));
ok('赛事类型字段位于盲注结构之前（ct_type 先于 ct_structure）', adminSrc.indexOf('id="ct_type"') < adminSrc.indexOf('id="ct_structure"'));
ok('表单含「奖励圈随报名人数自动更新」主开关 ct_dynamicRewards', /id="ct_dynamicRewards"/.test(adminSrc));
ok('主开关文案不再限定赏金猎人（全赛事通用）', (() => {
  const i = adminSrc.indexOf('奖励圈随报名人数自动更新');
  return i >= 0 && !adminSrc.slice(i, i + 80).includes('赏金猎人');
})());
ok('collectTournamentConfig 收集 dynamicRewards（任意赛事类型勾选即生效）',
  /dynamicRewards: !!\(\(document\.getElementById\('ct_dynamicRewards'\)/.test(adminSrc));
ok('Store 创建/编辑归一化：非赏金勾选主开关 → 强制两维全动态',
  /tournament\.dynamicRewards && tournament\.type !== 'entertainment_bounty'/.test(storeSrc)
  && /updates\.dynamicRewards === true && effType !== 'entertainment_bounty'/.test(storeSrc));
ok('存在 syncDynamicRewardsRow / onDynamicRewardsToggle 联动',
  /function syncDynamicRewardsRow\(/.test(adminSrc) && /function onDynamicRewardsToggle\(/.test(adminSrc));
ok('表单含通用双模式控件（进圈名次 ct_placesAuto / 奖励 ct_rewardAuto）',
  /id="ct_placesAuto"/.test(adminSrc) && /id="ct_rewardAuto"/.test(adminSrc)
  && /id="ct_placesPct"/.test(adminSrc) && /id="ct_rewardPct"/.test(adminSrc));
ok('存在双模式切换/预览函数', /function onRewardSchemeChange\(/.test(adminSrc) && /function updateRewardPreview\(/.test(adminSrc));
ok('collect 收集 placesAuto/rewardAuto 及其百分比',
  /placesAuto: \(document\.getElementById\('ct_placesAuto'\)/.test(adminSrc)
  && /rewardAuto: \(document\.getElementById\('ct_rewardAuto'\)/.test(adminSrc)
  && /placesPct: parseInt\(\(document\.getElementById\('ct_placesPct'\)/.test(adminSrc)
  && /rewardPct: parseInt\(\(document\.getElementById\('ct_rewardPct'\)/.test(adminSrc));
ok('表单含动态奖励内容输入 ct_rewardPointsPer 且 collect 透传',
  /id="ct_rewardPointsPer"/.test(adminSrc) && /rewardPointsPer: \(function\(\)/.test(adminSrc));
ok('create/edit/duplicate 均透传 rewardPointsPer',
  /rewardPointsPer:/.test(storeSrc) && storeSrc.indexOf('rewardPointsPer') > 0);
ok('store 与 server 动态刷新：赏金快捷仅在上方双模式未启用时生效（允许自定义覆盖）',
  /dynamicRewards && !t\.placesAuto && !t\.rewardAuto/.test(storeSrc)
  && /dynamicRewards && !t\.placesAuto && !t\.rewardAuto/.test(serverSrc));
ok('duplicateTournament 复制双模式开关与百分比', /placesAuto: !!t\.placesAuto/.test(storeSrc)
  && /rewardAuto: !!t\.rewardAuto/.test(storeSrc)
  && /placesPct: t\.placesPct \|\| 15/.test(storeSrc)
  && /rewardPct: t\.rewardPct \|\| 20/.test(storeSrc));
ok('duplicateTournament 复制 type（防止副本变 daily）', /type: t\.type \|\| 'daily'/.test(storeSrc));

console.log('\n===== E. 创建比赛行为（Store 实际调用） =====');

// 浏览器环境模拟
const storage = new Map();
const mockLocalStorage = {
  getItem: (k) => (storage.has(k) ? storage.get(k) : null),
  setItem: (k, v) => storage.set(k, String(v)),
  removeItem: (k) => storage.delete(k),
};
const sandbox = {
  localStorage: mockLocalStorage,
  window: { addEventListener: () => {} },
  document: { body: { getAttribute: () => 'test' }, addEventListener: () => {}, createElement: () => ({}) },
  BroadcastChannel: class { constructor() { this.onmessage = null; } postMessage() {} close() {} },
  WebSocket: class { constructor(u) { this.url = u; this.readyState = 0; } send() {} close() {} },
  console, setTimeout, clearTimeout, Math, Date, JSON, Object, Array, String, Number,
  parseInt, parseFloat, isNaN, Promise, Error, RegExp, Symbol, Map, Set,
};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
const loadFile = (f) => vm.runInContext(fs.readFileSync(path.join(ROOT, f), 'utf8'), sandbox, { filename: f });
loadFile('js/blinds.js');
loadFile('js/store.js');
vm.runInContext('this.Store = Store; this.BLIND_STRUCTURES = BLIND_STRUCTURES;', sandbox);
const { Store } = sandbox;

// 18 种玩法逐一创建，校验起始筹码 / 级别数 / 首级大盲
const mismatch = [];
ENT_KEYS.forEach((k, i) => {
  const s = ENTERTAINMENT_STRUCTURES[k];
  const t = Store.createTournament({ name: 'E2E-' + k, type: k, blindStructureKey: k, startTime: null });
  if (t.startingStack !== s.startingStack) mismatch.push(`${k} stack ${t.startingStack}≠${s.startingStack}`);
  if ((t.blindStructure || []).length !== s.levels.length) mismatch.push(`${k} levels ${(t.blindStructure || []).length}≠${s.levels.length}`);
  if (!t.blindStructure || t.blindStructure[0].bb !== s.levels[0].bb) mismatch.push(`${k} first bb 不符`);
});
ok('18 种玩法创建后起始筹码与级别表均与结构一致', mismatch.length === 0, mismatch);

// 不传 blindStructureKey 时按 type 推断（此前会错误回退 t30k）
const byType = Store.createTournament({ name: 'E2E-auto-hotpot', type: 'entertainment_hotpot' });
ok('只传 type 也能取到对应娱乐赛结构（起始 50000 / 25 级）',
  byType.startingStack === 50000 && byType.blindStructure.length === 25,
  { stack: byType.startingStack, levels: byType.blindStructure.length });

// 未知结构 + 非娱乐赛类型 → 回退 T2万，而非过去的 T3万
const fallback = Store.createTournament({ name: 'E2E-fallback', type: 'daily', blindStructureKey: 'not_exist_key' });
ok('未知结构回退 T2万（不再固定 T3万）', fallback.startingStack === 20000, { stack: fallback.startingStack });

// 显式起始筹码覆盖结构建议值
const custom = Store.createTournament({
  name: 'E2E-override', type: 'entertainment_squid', blindStructureKey: 'entertainment_squid', startingStack: 8888,
});
ok('显式起始筹码可覆盖结构建议值（8888）', custom.startingStack === 8888, { stack: custom.startingStack });
ok('覆盖起始筹码后 Addon 筹码同步为该值', custom.addonStack === 8888, { addonStack: custom.addonStack });

// 编辑比赛：切换结构后起始筹码随之更新，且可显式覆盖
const forEdit = Store.createTournament({ name: 'E2E-edit', type: 'entertainment_squid', blindStructureKey: 'entertainment_squid' });
const edited = Store.editTournament(forEdit.id, { blindStructureKey: 'entertainment_ocean' });
ok('编辑切换为海洋游戏后起始筹码变为 60000', edited && edited.startingStack === 60000, edited && { stack: edited.startingStack });
const edited2 = Store.editTournament(forEdit.id, { blindStructureKey: 'entertainment_squid', startingStack: 6666 });
ok('编辑时显式起始筹码优先于结构建议值（6666）', edited2 && edited2.startingStack === 6666, edited2 && { stack: edited2.startingStack });
const edited3 = Store.editTournament(forEdit.id, { type: 'entertainment_bombpot' });
ok('编辑时仅改类型也能同步该玩法结构（炸弹池 60000 / 25 级）',
  edited3 && edited3.startingStack === 60000 && edited3.blindStructure.length === 25,
  edited3 && { stack: edited3.startingStack, levels: edited3.blindStructure.length });

console.log('\n===== E2. 赏金猎人动态奖励圈（随报名数自动更新） =====');

// 创建赏金猎人赛 → dynamicRewards 默认开启；报名 N 人 → 奖励圈随之扩大
const bounty = Store.createTournament({ name: 'E2E-bounty-dynamic', type: 'entertainment_bounty' });
ok('赏金猎人创建即默认开启动态奖励', !!bounty && bounty.dynamicRewards === true, bounty && { dr: bounty.dynamicRewards });

// 0 人 → 无奖励圈（等待首名报名后生成）
ok('0 人时奖励圈为空（报名后自动生成）',
  bounty && (bounty.payoutPlaces || 0) === 0, bounty && { places: bounty.payoutPlaces });

// 报名 1~N 人逐步验证
function signupN(tid, n) {
  for (let i = 0; i < n; i++) Store.addPlayer(tid, { name: '猎人' + (i + 1) });
  return Store.getTournament(tid);
}
let bt = signupN(bounty.id, 5);
ok('报名 5 人 → 动态生成奖励圈（3 名）', bt && bt.payoutPlaces === 3, bt && { places: bt.payoutPlaces, tickets: bt.payoutTickets });
ok('5 人时每名进圈者至少 1 张门票', bt && bt.payoutTickets.length === 3 && bt.payoutTickets.every(v => v >= 1),
  bt && bt.payoutTickets);
bt = signupN(bounty.id, 15); // 累计 20 人
ok('累计报名 20 人 → 奖励圈扩至 4 名', bt && bt.payoutPlaces === 4, bt && { places: bt.payoutPlaces, tickets: bt.payoutTickets });
ok('20 人时奖励随人数放大（冠军 ≥ 3 张）', bt && bt.payoutTickets[0] >= 3, bt && bt.payoutTickets);
ok('动态奖励不发放月票（全部为 0）', bt && Array.isArray(bt.payoutMonthlyTickets) && bt.payoutMonthlyTickets.every(v => v === 0),
  bt && bt.payoutMonthlyTickets);

// 退赛 10 人 → 剩余 10 人 → 奖励圈收缩为 3 名（10*0.2=2 → round 后保底 3）
const pids = bt.players.slice(0, 10).map(p => p.id);
for (const pid of pids) Store.withdrawPlayer(bounty.id, pid);
bt = Store.getTournament(bounty.id);
ok('退赛至 10 人 → 奖励圈收缩为 3 名', bt && (bt.players || []).length === 10 && bt.payoutPlaces === 3,
  bt && { n: (bt.players || []).length, places: bt.payoutPlaces });

// 关闭动态 → 手动表生效，不再被报名数覆盖
const offEdit = Store.editTournament(bounty.id, { dynamicRewards: false, payoutPlaces: 6, payoutTickets: [1,1,1,1,1,1], payoutPoints: [5,4,3,2,1,0] });
ok('关闭动态后可保存手动奖励圈（6 名）', offEdit && offEdit.dynamicRewards === false && offEdit.payoutPlaces === 6,
  offEdit && { dr: offEdit.dynamicRewards, places: offEdit.payoutPlaces });
Store.addPlayer(bounty.id, { name: '手动后再加1人' });
const afterOff = Store.getTournament(bounty.id);
ok('关闭动态后报名人数变化不再覆盖奖励圈（保持 6 名）', afterOff && afterOff.payoutPlaces === 6,
  afterOff && { n: (afterOff.players || []).length, places: afterOff.payoutPlaces });

// 重新开启动态（11 人 < 默认触发人数 20）→ 未达标：按已配置固定奖励表执行（6 名）
const onEdit = Store.editTournament(bounty.id, { dynamicRewards: true });
ok('重新开启动态（11 人未达标）→ 按固定奖励表执行（6 名）',
  onEdit && onEdit.dynamicRewards === true && onEdit.payoutPlaces === 6,
  onEdit && { n: (onEdit.players || []).length, places: onEdit.payoutPlaces });

// 复制比赛：保留 dynamicRewards=false（防止手动表在副本中被"默认开启动态"覆盖清空）
const manualBounty = Store.createTournament({ name: '手动赏金', type: 'entertainment_bounty', dynamicRewards: false, payoutPlaces: 5, payoutTickets: [2,2,1,1,1], payoutPoints: [10,8,6,4,2] });
const dupManual = Store.duplicateTournament(manualBounty.id);
ok('复制手动赏金赛保留 dynamicRewards=false', dupManual && dupManual.dynamicRewards === false, dupManual && { dr: dupManual.dynamicRewards });
ok('复制手动赏金赛保留手动奖励圈（5 名）', dupManual && dupManual.payoutPlaces === 5,
  dupManual && { places: dupManual.payoutPlaces, tickets: dupManual.payoutTickets });
const dupAuto = Store.duplicateTournament(bounty.id); // bounty 此刻开启动态 + 配置过固定奖励表
ok('复制动态赏金赛保留 dynamicRewards=true 与固定奖励表（未达标回落基准 6 名）',
  dupAuto && dupAuto.dynamicRewards === true && dupAuto.payoutPlaces === 6 && dupAuto.manualRewardsSet === true,
  dupAuto && { dr: dupAuto.dynamicRewards, places: dupAuto.payoutPlaces });

// 动态奖励内容可配置：rewardPointsPer=0 → 不发积分；动态一律不发月票
const bpNoPts = Store.createTournament({ name: '动态不发积分', type: 'entertainment_bounty', dynamicRewards: true, rewardPointsPer: 0 });
for (let i = 0; i < 6; i++) Store.addPlayer(bpNoPts.id, { name: 'q' + i });
const bpNoPtsT = Store.getTournament(bpNoPts.id);
ok('动态积分折算设为 0 后不发积分且无月票',
  bpNoPtsT && Array.isArray(bpNoPtsT.payoutPoints) && bpNoPtsT.payoutPoints.every(v => v === 0)
    && bpNoPtsT.payoutMonthlyTickets.every(v => v === 0),
  bpNoPtsT && { points: bpNoPtsT.payoutPoints, monthly: bpNoPtsT.payoutMonthlyTickets });
const genCfg = Store.createTournament({ name: '动态积分折算50', type: 'daily', rewardAuto: true, rewardPct: 50, rewardPointsPer: 50, placesAuto: false, payoutPlaces: 4, entryTickets: 1 });
for (let i = 0; i < 8; i++) Store.addPlayer(genCfg.id, { name: 'r' + i });
const genCfgT = Store.getTournament(genCfg.id);
ok('动态池报名 <20 人（8 人）→ 固定奖励回落（前 3 名 3/2/1，积分=门票×折算分，无月票）',
  genCfgT && genCfgT.payoutPlaces === 3
    && JSON.stringify(genCfgT.payoutTickets) === '[3,2,1]'
    && JSON.stringify(genCfgT.payoutPoints) === '[150,100,50]'
    && genCfgT.payoutMonthlyTickets.every(v => v === 0),
  genCfgT && { places: genCfgT.payoutPlaces, tickets: genCfgT.payoutTickets, points: genCfgT.payoutPoints, monthly: genCfgT.payoutMonthlyTickets });

const dynDaily = Store.createTournament({ name: '日赛主开关', type: 'daily', dynamicRewards: true, rewardMinPlayers: 5 });
ok('日赛勾选主开关 → dynamicRewards/placesAuto/rewardAuto 均为 true', dynDaily
  && dynDaily.dynamicRewards === true && dynDaily.placesAuto === true && dynDaily.rewardAuto === true,
  dynDaily && { dr: dynDaily.dynamicRewards, pa: dynDaily.placesAuto, ra: dynDaily.rewardAuto });
for (let i = 0; i < 3; i++) Store.addPlayer(dynDaily.id, { name: 'd' + i });
const underD = Store.getTournament(dynDaily.id);
ok('日赛主开关 3 人（未达 5 人门槛）→ 固定回落前三名', underD && underD.payoutPlaces === 3
  && JSON.stringify(underD.payoutTickets) === '[3,2,1]',
  underD && { places: underD.payoutPlaces, tickets: underD.payoutTickets });
Store.addPlayer(dynDaily.id, { name: 'd3' }); Store.addPlayer(dynDaily.id, { name: 'd4' });
const reachD = Store.getTournament(dynDaily.id);
ok('日赛主开关满 5 人 → 切换动态计算（自动名次 / 门票池 / 不发月票）', reachD
  && reachD.payoutPlaces > 0 && (reachD.payoutPlaces || 0) >= 3
  && reachD.payoutMonthlyTickets.every(v => v === 0),
  reachD && { places: reachD.payoutPlaces, tickets: reachD.payoutTickets });

// 动态池门槛边界：19 人固定回落，第 20 名加入后切换为动态池
const thrT = Store.createTournament({ name: '门槛测试', type: 'daily', rewardAuto: true, rewardPct: 20, payoutPlaces: 4, entryTickets: 1 });
for (let i = 0; i < 19; i++) Store.addPlayer(thrT.id, { name: 'h' + i });
const thr19 = Store.getTournament(thrT.id);
ok('19 人时仍为固定回落（前 3 名）', thr19 && thr19.payoutPlaces === 3 && JSON.stringify(thr19.payoutTickets) === '[3,2,1]',
  thr19 && { places: thr19.payoutPlaces, tickets: thr19.payoutTickets });
Store.addPlayer(thrT.id, { name: 'h20' });
const thr20 = Store.getTournament(thrT.id);
ok('满 20 人 → 切换为动态池（20 票×20%=4 张）', thr20 && thr20.payoutPlaces === 4
  && (thr20.payoutTickets || []).reduce((a, b) => a + b, 0) === 4,
  thr20 && { places: thr20.payoutPlaces, tickets: thr20.payoutTickets });

const basisT = Store.createTournament({ name: '按票数门槛', type: 'daily', rewardAuto: true, rewardPct: 20, entryTickets: 2, payoutPlaces: 3, rewardMinPlayers: 10, rewardMinBasis: 'tickets' });
ok('创建时持久化 rewardMinBasis=tickets', basisT && basisT.rewardMinBasis === 'tickets', basisT && { b: basisT.rewardMinBasis });
for (let i = 0; i < 4; i++) Store.addPlayer(basisT.id, { name: 'bt' + i }); // 4人×2票=8 <10
const basisUnder = Store.getTournament(basisT.id);
ok('按票数门槛：4人×2票=8（未达 10）→ 固定回落', basisUnder && basisUnder.payoutPlaces === 3
  && JSON.stringify(basisUnder.payoutTickets) === '[3,2,1]',
  basisUnder && { places: basisUnder.payoutPlaces, tickets: basisUnder.payoutTickets });
Store.addPlayer(basisT.id, { name: 'bt4' }); // 5人×2票=10 → 达标
const basisHit = Store.getTournament(basisT.id);
ok('按票数门槛：5人×2票=10（达标）→ 动态池 10 票×20%=2 张', basisHit && basisHit.payoutPlaces === 3
  && (basisHit.payoutTickets || []).reduce((a, b) => a + b, 0) === 2,
  basisHit && { places: basisHit.payoutPlaces, tickets: basisHit.payoutTickets });
const basisCopy = Store.duplicateTournament(basisT.id);
ok('复制比赛保留 rewardMinBasis / rewardMinPlayers', basisCopy && basisCopy.rewardMinBasis === 'tickets'
  && basisCopy.rewardMinPlayers === 10,
  basisCopy && { b: basisCopy.rewardMinBasis, m: basisCopy.rewardMinPlayers });
// 未指定依据 → 默认按报名人数（players），不破坏既有行为
const basisDefault = Store.createTournament({ name: '默认依据', type: 'daily', rewardAuto: true });
ok('未指定 rewardMinBasis → 默认 players', basisDefault && basisDefault.rewardMinBasis === 'players',
  basisDefault && { b: basisDefault.rewardMinBasis });

// 赏金猎人可重复击杀：victim 复活后同一位击杀者可再次标记
const repKill = Store.createTournament({ name: '重复击杀', type: 'entertainment_bounty', dynamicRewards: false });
const kA = Store.addPlayer(repKill.id, { name: '猎头A' });
const kB = Store.addPlayer(repKill.id, { name: '猎物B' });
let kr = Store.addKill(repKill.id, kA.id, kB.id);
ok('首次击杀标记成功', !!kr && !kr.error, kr && kr.error);
Store.eliminatePlayer(repKill.id, kB.id);
Store.revivePlayer(repKill.id, kB.id);
kr = Store.addKill(repKill.id, kA.id, kB.id);
const repT = Store.getTournament(repKill.id);
ok('猎物复活后可被同一位击杀者再次击杀（重复击杀累计 +1）',
  !!kr && !kr.error && (repT.kills || []).length === 2,
  kr && kr.error || repT && { kills: repT.kills.length, counts: Store.getKillCounts(repKill.id) });
const nonBounty = Store.createTournament({ name: '非赏金', type: 'daily' });
const nA = Store.addPlayer(nonBounty.id, { name: 'X' });
const nB = Store.addPlayer(nonBounty.id, { name: 'Y' });
ok('非赏金赛禁止击杀标记', !!Store.addKill(nonBounty.id, nA.id, nB.id).error,
  Store.addKill(nonBounty.id, nA.id, nB.id));

console.log('\n===== E3. 双端同函数体（store 与 server 禁止单端私改） =====');
const serverSrc2 = fs.readFileSync(path.join(ROOT, 'server', 'sync-server.js'), 'utf8');
const storeSrc2 = fs.readFileSync(path.join(ROOT, 'js', 'store.js'), 'utf8');
const norm = (s) => s.replace(/\s+/g, ' ');
const grabFn = (src, name) => {
  const start = src.indexOf('function ' + name + '(');
  if (start < 0) return null;
  const brace = src.indexOf('{', start);
  let depth = 0, end = -1;
  for (let i = brace; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) { end = i; break; } }
  }
  return end > 0 ? src.slice(start, end + 1) : null;
};
const sFn = grabFn(storeSrc2, 'computeBountyPayouts');
const cFn = grabFn(serverSrc2, 'computeBountyPayouts');
ok('双端均含 computeBountyPayouts', !!(sFn && cFn));
ok('双端 computeBountyPayouts 函数体完全一致', !!(sFn && cFn) && norm(sFn) === norm(cFn), {
  store: norm(sFn || '').slice(0, 120),
  server: norm(cFn || '').slice(0, 120),
});
ok('server 报名/退赛后调用镜像刷新', /refreshMirrorDynamicRewards\(t\)/.test(serverSrc2)
  && serverSrc2.indexOf('refreshMirrorDynamicRewards(t);') >= 0);
// apiSignup 内 push 选手后紧跟刷新（防止误删触发点）
const signupIdx = serverSrc2.indexOf('t.players.push(player);');
const refreshIdx = serverSrc2.indexOf('refreshMirrorDynamicRewards(t);', signupIdx);
ok('apiSignup 报名后紧接刷新（触发点未被破坏）', signupIdx >= 0 && refreshIdx > signupIdx && refreshIdx - signupIdx < 400,
  { signup: signupIdx, refreshGap: refreshIdx > 0 ? refreshIdx - signupIdx : -1 });

console.log('\n===== E3b. 通用双模式动态奖励（固定/动态可自由搭配） =====');
const gsFn = grabFn(storeSrc2, 'computeAutoPayouts');
const gcFn = grabFn(serverSrc2, 'computeAutoPayouts');
ok('双端均含 computeAutoPayouts', !!(gsFn && gcFn));
ok('双端 computeAutoPayouts 函数体完全一致', !!(gsFn && gcFn) && norm(gsFn) === norm(gcFn), {
  store: norm(gsFn || '').slice(0, 100),
  server: norm(gcFn || '').slice(0, 100),
});
ok('server apiRebuy / apiAddon 后同样刷新镜像', serverSrc2.split('refreshMirrorDynamicRewards(t);').length - 1 >= 4,
  { count: serverSrc2.split('refreshMirrorDynamicRewards(t);').length - 1 });

// 四象限行为验证（vm Store）
const mkGen = (extra, players) => {
  const t0 = Store.createTournament(Object.assign({ name: 'G', type: 'daily', entryTickets: 1, rebuyTickets: 1, addonTickets: 1 }, extra || {}));
  for (let i = 0; i < (players || 0); i++) Store.addPlayer(t0.id, { name: 'G' + i });
  return Store.getTournament(t0.id);
};
// ① 固定 + 固定（现状默认）
const g1 = mkGen({ payoutPlaces: 4, payoutTickets: [3, 2, 1, 1], payoutPoints: [10, 8, 5, 3] }, 12);
ok('① 固定名次+固定奖励：保持手动值', g1 && g1.placesAuto === false && g1.rewardAuto === false
  && g1.payoutPlaces === 4 && JSON.stringify(g1.payoutTickets) === '[3,2,1,1]',
  g1 && { places: g1.payoutPlaces, tickets: g1.payoutTickets });
// ② 动态名次 + 固定奖励
const g2 = mkGen({ placesAuto: true, placesPct: 25, payoutTickets: [5, 4, 3, 2], payoutPoints: [20, 10, 5, 2] }, 20);
ok('② 动态名次（20 人 ×25% = 5 名）手动奖励表不被截断（保留 4 项）',
  g2 && g2.payoutPlaces === 5 && JSON.stringify(g2.payoutTickets) === '[5,4,3,2]',
  g2 && { places: g2.payoutPlaces, tickets: g2.payoutTickets });
// 追加报名 → 名次随人数变，表仍保留
const g2more = (() => { const tm = Store.createTournament({ name: 'G2m', type: 'daily', entryTickets: 1, placesAuto: true, placesPct: 25, payoutTickets: [5, 4, 3, 2] }); for (let i = 0; i < 28; i++) Store.addPlayer(tm.id, { name: 'm' + i }); return Store.getTournament(tm.id); })();
ok('②b 追加报名后名次更新为 7、表保留', g2more && g2more.payoutPlaces === 7 && JSON.stringify(g2more.payoutTickets) === '[5,4,3,2]',
  g2more && { places: g2more.payoutPlaces, tickets: g2more.payoutTickets });
// ③ 固定名次 + 动态门票池
const g3 = mkGen({ rewardAuto: true, rewardPct: 20, payoutPlaces: 4 }, 20);
const g3sum = (g3.payoutTickets || []).reduce((a, b) => a + b, 0);
ok('③ 固定 4 名 + 动态池(20 票×20%=4 张) 总额=4', g3 && g3.rewardAuto === true && g3.payoutPlaces === 4 && g3sum === 4,
  g3 && { tickets: g3.payoutTickets, sum: g3sum });
// ④ 动态名次 + 动态池（全自动）
const g4 = mkGen({ placesAuto: true, placesPct: 20, rewardAuto: true, rewardPct: 20 }, 40);
const g4sum = (g4.payoutTickets || []).reduce((a, b) => a + b, 0);
ok('④ 40 人 名次=8 + 池 8 张，总额=8 且递减', g4 && g4.payoutPlaces === 8 && g4sum === 8,
  g4 && { places: g4.payoutPlaces, tickets: g4.payoutTickets });
// 名次越前门票越多（递减校验，0 允许在尾部）
const mono = (arr) => arr.every((v, i) => i === 0 || arr[i - 1] >= v);
ok('动态池分配保持单调不增（名次越前越多）', mono(g4.payoutTickets || []), g4.payoutTickets);

// ⑤ 动态触发人数可自定义 + 未达标用固定（手动）奖励表
const g5 = (() => {
  const tm = Store.createTournament({ name: 'G5', type: 'daily', entryTickets: 1, rewardAuto: true, rewardPct: 20, rewardMinPlayers: 8,
    payoutPlaces: 5, payoutTickets: [2, 2, 1, 1, 1], payoutMonthlyTickets: [1, 0, 0, 0, 0], payoutPoints: [10, 8, 6, 4, 2] });
  for (let i = 0; i < 7; i++) Store.addPlayer(tm.id, { name: 's' + i });
  return Store.getTournament(tm.id);
})();
ok('⑤ 自定义触发人数 8：7 人时按固定表原样保留（5 名/2,2,1,1,1）',
  g5 && g5.payoutPlaces === 5 && JSON.stringify(g5.payoutTickets) === '[2,2,1,1,1]'
    && JSON.stringify(g5.payoutMonthlyTickets) === '[1,0,0,0,0]',
  g5 && { places: g5.payoutPlaces, tickets: g5.payoutTickets, monthly: g5.payoutMonthlyTickets });
const g5b = (() => {
  const tm = Store.createTournament({ name: 'G5b', type: 'daily', entryTickets: 1, rewardAuto: true, rewardPct: 20, rewardMinPlayers: 8,
    payoutPlaces: 5, payoutTickets: [2, 2, 1, 1, 1], payoutMonthlyTickets: [1, 0, 0, 0, 0], payoutPoints: [10, 8, 6, 4, 2] });
  for (let i = 0; i < 8; i++) Store.addPlayer(tm.id, { name: 'u' + i });
  return Store.getTournament(tm.id);
})();
const g5bSum = (g5b.payoutTickets || []).reduce((a, b) => a + b, 0);
ok('⑤b 满 8 人切换动态池（8 票×20%=1 张）', g5b && g5b.payoutPlaces === 5 && g5bSum === 1,
  g5b && { places: g5b.payoutPlaces, tickets: g5b.payoutTickets, sum: g5bSum });

console.log('\n===== F. 统一查询入口 =====');
ok('getStructure 可查正规赛', !!getStructure('t20k') && getStructure('t20k').startingStack === 20000);
ok('getStructure 可查娱乐赛', !!getStructure('entertainment_mushroom'));
ok('getStructure 对未知 key 返回 null', getStructure('__nope__') === null);
ok('正规赛 5 档起始筹码各不相同', new Set(Object.values(BLIND_STRUCTURES).map(s => s.startingStack)).size === 5);

console.log(`\n结果: ${passed} 通过, ${failed} 失败\n`);
process.exit(failed > 0 ? 1 : 0);
