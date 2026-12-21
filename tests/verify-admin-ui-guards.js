// 无需服务器：后台 UI 与稳定性守卫
//  1) 全局流水五个统计区块各自独立的统计期间（经营总览/核心资产净额/收支渠道明细/收支 TOP 渠道/流水明细）
//  2) 会员统计卡片：新增 / 活跃 分开显示、可点击筛选、行级元数据、口径一致
//  3) 后台「反复刷新」闸门：后台请求 401 不再 reload、reload 全站只允许一次/分钟、快照内容一致不重建
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
let pass = 0, fail = 0;
const fails = [];
function ok(cond, msg, extra) {
  if (cond) { pass++; }
  else { fail++; fails.push(msg + (extra ? ' → ' + JSON.stringify(extra) : '')); console.log('✗ ' + msg + (extra ? ' → ' + JSON.stringify(extra) : '')); }
}
function fnBody(src, name) {
  const at = src.indexOf('function ' + name + '(');
  if (at < 0) return '';
  const i = src.indexOf('{', at);
  let depth = 0;
  for (let j = i; j < src.length; j++) {
    if (src[j] === '{') depth++;
    else if (src[j] === '}') { depth--; if (depth === 0) return src.slice(at, j + 1); }
  }
  return src.slice(at);
}

const admin = fs.readFileSync(path.join(ROOT, 'js/admin.js'), 'utf8');
const cssAdmin = fs.readFileSync(path.join(ROOT, 'css/admin.css'), 'utf8');

// —— 1) 各统计区块独立时间筛选 ——
ok(/const TX_BLOCKS = \[/.test(admin), '定义 TX_BLOCKS 区块清单');
['ov', 'kpi', 'ch', 'top', 'detail'].forEach(k => ok(admin.includes(`{ key: '${k}'`), `区块登记：${k}`));
ok(/let __txBlockPeriod = \{ ov: 'follow', kpi: 'follow', ch: 'follow', top: 'follow', detail: 'follow' \}/.test(admin),
  '每个区块各自持有期间状态，默认「跟随顶部」');
ok(/function txRangeOfBlock\(key\)/.test(admin) && /function setTxBlockRange\(key, mode\)/.test(admin), '提供区块期间解析与切换函数');
const sel = fnBody(admin, 'txBlockPill');
ok(/onchange="setTxBlockRange\('/.test(sel) && /跟随顶部/.test(sel), '各模块提供「独立统计期间」控件（含跟随顶部选项）');
ok(/blkCtl = \(key\) => `[^`]*\$\{txBlockPill\(key/.test(admin), '模块标题处就地渲染期间控件（用户框定的位置）');
ok((admin.match(/blkCtl\('/g) || []).length === 4, '四个统计区块各自在标题处有就地期间控件',
  (admin.match(/blkCtl\('/g) || []).length);
ok((admin.match(/blkBadge\('/g) || []).length === 2, '次级位置（详细卡头 / 科目汇总）只显示生效徽标，不重复放控件',
  (admin.match(/blkBadge\('/g) || []).length);
const load = fnBody(admin, 'loadTransactionsView');
ok(/const wanted = \{\};/.test(load) && /TX_BLOCKS\.forEach\(b => \{ const r = txRangeOfBlock\(b\.key\); wanted\[/.test(load),
  '取数前汇总所有区块需要的区间（去重），且传 b.key（传对象会退化成默认区间）');
ok(!/txRangeOfBlock\(b\)|txBlockFin\(b\)|txBlockRows\(b\)|txBlockLabel\(b\)/.test(admin),
  '禁止把区块对象直接当 key 传入（txRangeOfBlock/txBlockFin/txBlockRows/txBlockLabel 必须传 key）');
ok(/await Promise\.all\(Object\.keys\(wanted\)\.map/.test(load), '各区间数据并行拉取');
ok(/__txBlockData\[b\.key\] = \{ rows: d\.rows, fin: d\.fin, total: d\.total, label: r\.label \}/.test(load),
  '每个区块落到自己的 fin/rows/label（互不串数据）');
ok(/const finKpi = txBlockFin\('kpi'\)/.test(admin) && /const finCh = txBlockFin\('ch'\)/.test(admin) && /const finTop = txBlockFin\('top'\)/.test(admin),
  '核心资产净额 / 收支渠道明细 / 收支 TOP 渠道各自取自己区间的汇总');
ok(/const fin = txBlockFin\('ov'\)/.test(admin), '经营总览用自己区间的汇总（区间标签同步显示）');
ok(/function renderOverviewStatsHtml\(fin, online, local, generatedAt\)/.test(admin)
  && /txBlockPill\('ov'/.test(admin), '经营总览标题就地提供自己的期间控件（取代原静态文字）');
ok(/return txBlockRows\('detail'\)\.filter\(r => \{/.test(admin), '流水明细列表按明细区块区间取数');
ok(/txBlockTotal\('detail'\)/.test(admin) && /const fin = txBlockFin\('detail'\)/.test(admin), '明细计数与 CSV 导出跟随明细区块区间');
ok(/function resetTxBlockRanges\(\)/.test(admin) && /id="txResetBlocks"/.test(admin), '提供「全部跟随顶部」一键复位');
ok(/function txDataSignature\(\)/.test(admin) && /for \(const b of TX_BLOCKS\)/.test(fnBody(admin, 'txDataSignature')),
  '静默刷新签名包含各区块期间（改期间必定重绘，数据未变不重绘）');
ok(/\.tx-blk-pill\.on/.test(cssAdmin) && /\.tx-blk-pill \{/.test(cssAdmin) && /\.tx-pill-sel/.test(cssAdmin),
  '期间控件有按钮样式与高亮态');

// —— 2) 会员统计卡片：新增/活跃分开 + 可点击筛选 ——
const stat = fnBody(admin, 'loadServerUsersStats');
ok(!/adminApi\('\/api\/admin\/user-stats'\)/.test(stat), '卡片数字改为按本机用户数据计算（保证与筛选结果一致）');
ok(/memberWindowStat\(users, w\.key\)/.test(stat), '按窗口计算新增/活跃');
ok((stat.match(/uc-num/g) || []).length >= 4, '卡片用独立数字块展示', (stat.match(/uc-num/g) || []).length);
ok(/setMemberFilter\('\$\{w\.key\}','new'/.test(stat) && /setMemberFilter\('\$\{w\.key\}','active'/.test(stat),
  '每个期间卡片的「新增用户 / 活跃用户」都可点击筛选');
ok(/chip\('禁用', sum\.disabled, 'disabled'/.test(stat) && /chip\('邮箱验证', sum\.verified, 'verified'/.test(stat) && /chip\('已开通知', sum\.notify, 'notify'/.test(stat),
  '汇总卡片的 禁用/邮箱验证/通知 也可点击筛选');
ok(/当前筛选：<b>/.test(stat) && /取消筛选/.test(stat), '显示当前筛选条件并可一键取消');
const match = fnBody(admin, 'memberFilterMatch');
const rowMatch = fnBody(admin, 'rowMatchesMemberFilter');
ok(/f\.kind === 'new'/.test(match) && /u\.createdAt/.test(match), '新增 = 窗口内注册（createdAt）');
ok(/f\.kind === 'active'/.test(match) && /u\.lastLoginAt \|\| u\.createdAt/.test(match), '活跃 = 窗口内有登录（lastLoginAt，回退注册时间）');
ok(/memberWindowStart\(f\.win\)/.test(match) && /memberWindowStart\(f\.win\)/.test(rowMatch), '行级筛选与卡片使用同一窗口边界（数字与条数一致）');
ok(/data-created="\$\{escapeAttr\(u\.createdAt/.test(admin) && /data-login="\$\{escapeAttr\(u\.lastLoginAt/.test(admin)
  && /data-disabled="\$\{u\.disabled/.test(admin) && /data-verified="\$\{u\.emailVerified/.test(admin) && /data-notify="\$\{notifyEnabledUser\(u\)/.test(admin),
  '注册用户行挂上 注册/登录/禁用/验证/通知 元数据');
ok(/function applyMemberFilters\(\)/.test(admin) && /function filterMemberRows\(keyword\) \{\n  window\.__memberKeyword/.test(admin),
  '搜索关键词与卡片筛选叠加生效（统一入口 applyMemberFilters）');
ok(/const periodOn = !!__memberFilter\.kind/.test(fnBody(admin, 'applyMemberFilters')),
  '期间筛选生效时隐藏本地会员行（避免与注册时间口径混用）');
ok(/\.ucard \{/.test(cssAdmin) && /\.uc-num\.uc-on/.test(cssAdmin) && /\.uc-filterbar \{/.test(cssAdmin), '卡片/数字块/筛选条样式齐备');

// —— 3) 反复刷新闸门 ——
const safe = fnBody(admin, 'safeReload');
ok(/function safeReload\(reason\)/.test(admin) && /now - __lastHardReloadAt < 60000/.test(safe),
  '整页重载有 60 秒闸门（不会成环）');
ok((admin.match(/location\.reload\(\)/g) || []).length === 1, '全站只剩 safeReload 内部一处 location.reload()',
  (admin.match(/location\.reload\(\)/g) || []).length);
const api = fnBody(admin, 'adminApi');
ok(!/location\.reload\(\)/.test(api) && /showLoginOverlaySafely\(\)/.test(api),
  '后台接口 401 改为就地回到登录层（不再刷新浏览器）');
const showOv = fnBody(admin, 'showLoginOverlaySafely');
ok(/adminLoginOverlay/.test(showOv) && /stopTxAutoRefresh/.test(showOv), '会话失效会停掉流水定时器并显示登录层');
ok(/function snapshotSig\(msg\)/.test(admin) && /if \(sig === __lastSnapshotSig\) return;/.test(admin),
  '同步快照内容一致时跳过整页重建（断线重连不再反复重建页面）');

// —— 4) 行为级单测：区块独立期间真的会产生「另一个区间的取数」（防 b/b.key 传参错） ——
// 事故：loadTransactionsView 里写成 TX_BLOCKS.forEach(b => txRangeOfBlock(b))（传对象而非 key），
// 结果下拉框能切换、但取数与徽标仍走默认区间（改了没生效）。这里把真实函数体放进沙箱跑一遍。
(function behavioral() {
  const vm = require('vm');
  function slice(src, from, to) { const a = src.indexOf(from); if (a < 0) return ''; const b = src.indexOf(to, a + from.length); return src.slice(a, b < 0 ? src.length : b); }
  const src = admin;
  const code = [
    slice(src, 'const TX_BLOCKS = [', '];') + '];',
    slice(src, 'const TX_PERIOD_OPTS = [', '];') + '];',
    "let __txBlockPeriod = { ov: 'follow', kpi: 'follow', ch: 'follow', top: 'follow', detail: 'follow' };",
    slice(src, 'function txRangeOf(mode, now) {', '\n// 设置区间并重新加载'),
    slice(src, 'function txDateStr(d) {', '\n}') + '\n}',
    slice(src, 'function txRangeOfBlock(key) {', '\n}') + '\n}',
  ].join('\n');
  const sandbox = { __txRangeFrom: '', __txRangeTo: '', __txRangeLabel: '全部', __txRangeMode: 'all' };
  let ctx;
  try {
    vm.createContext(sandbox);
    vm.runInContext(code, sandbox);
    // 复刻 loadTransactionsView 里的区间收集（与源码同结构）
    vm.runInContext(`
      function buildWanted() {
        const __txRangeFrom = this.__txRangeFrom, __txRangeTo = this.__txRangeTo;
        const wanted = {};
        wanted[__txRangeFrom + '|' + __txRangeTo] = { from: __txRangeFrom, to: __txRangeTo };
        TX_BLOCKS.forEach(b => { const r = txRangeOfBlock(b.key); wanted[r.from + '|' + r.to] = { from: r.from, to: r.to }; });
        return wanted;
      }
      __wantedFollow = buildWanted();
      __txBlockPeriod.kpi = 'today';
      __txBlockPeriod.detail = 'month';
      __wantedMixed = buildWanted();
      __kpiRange = txRangeOfBlock('kpi');
      __detailRange = txRangeOfBlock('detail');
      __followRange = txRangeOfBlock('ov');
    `, sandbox, { filename: 'tx-block-range.js' });
    ctx = sandbox;
  } catch (e) {
    ok(false, '区块区间逻辑沙箱执行失败', e.message);
    return;
  }
  const keysFollow = Object.keys(ctx.__wantedFollow || {});
  const keysMixed = Object.keys(ctx.__wantedMixed || {});
  ok(keysFollow.length === 1, '全部跟随顶部时只取 1 个区间（不重复请求）', keysFollow);
  ok(keysMixed.length === 3, '两个区块改独立期间后共取 3 个区间（顶部 + 今日 + 本月）', keysMixed);
  const today = new Date();
  const ymd = today.getFullYear() + '-' + String(today.getMonth() + 1).padStart(2, '0') + '-' + String(today.getDate()).padStart(2, '0');
  ok(keysMixed.some(k => k === ymd + '|' + ymd), '包含「今日」区间（kpi 区块独立生效）', keysMixed);
  ok(keysMixed.some(k => k.endsWith('|' + ymd) && k.split('|')[0] !== ymd), '包含「本月」区间（from≠to，detail 区块独立生效）', keysMixed);
  ok(String(ctx.__kpiRange.label).indexOf('今日（') === 0, 'kpi 区块标签 = 今日（…）', ctx.__kpiRange && ctx.__kpiRange.label);
  ok(String(ctx.__detailRange.label).indexOf('本月（') === 0, 'detail 区块标签 = 本月（…）', ctx.__detailRange && ctx.__detailRange.label);
  ok(ctx.__followRange.from === '' && ctx.__followRange.label === '全部', '未改期间的区块仍跟随顶部（全部）', ctx.__followRange);
  // 传错参数（把区块对象当 key）会退化成「跟随顶部」——正是本次事故的形态
  vm.runInContext("__typoRange = txRangeOfBlock({ key: 'kpi', name: 'x' });", sandbox);
  ok(ctx.__typoRange.from === '' && ctx.__typoRange.label === '全部',
    '把区块对象当 key 传入会退化成默认区间（因此调用点必须传 b.key）');
})();

console.log(`\n结果: ${pass} 通过, ${fail} 失败`);
if (fail) {
  console.log('失败项:');
  fails.forEach(f => console.log('  - ' + f));
  process.exit(1);
} else {
  console.log('后台 UI 与稳定性守卫 ✅');
}
