// 无需服务器：静态守卫「全局流水全部统计实时刷新」链路
// 事故背景：经营总览的库存盘点被永久缓存（__ovInvCache）→ 页面停留久了仍显示旧库存；
// 自动刷新在搜索框聚焦时整轮跳过 → 统计数字停止更新；快捷区间在点击时算死 → 跨天后仍按昨天统计。
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
let pass = 0, fail = 0;
const fails = [];
function ok(cond, msg, extra) {
  if (cond) { pass++; }
  else { fail++; fails.push(msg + (extra ? ' → ' + JSON.stringify(extra) : '')); console.log('✗ ' + msg + (extra ? ' → ' + JSON.stringify(extra) : '')); }
}

const admin = fs.readFileSync(path.join(ROOT, 'js/admin.js'), 'utf8');
const srv = fs.readFileSync(path.join(ROOT, 'server/sync-server.js'), 'utf8');

// 按大括号配平切出单个函数体，避免同名字段出现在别的函数里造成假绿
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
// 按 handler 作用域切服务端接口（从 pathname 判断到下一个顶层路由判断）
function handlerBody(src, route) {
  const at = src.indexOf("pathname === '" + route + "'");
  if (at < 0) return '';
  const next = src.indexOf("\n  if (method === ", at + 10);
  return src.slice(at, next < 0 ? at + 4000 : next);
}

// —— A) 经营总览（库存盘点）不再缓存 ——
const ov = fnBody(admin, 'loadOverviewStats');
ok(!!ov, '存在 loadOverviewStats');
ok(!/__ovInvCache/.test(admin), '已彻底移除库存盘点永久缓存 __ovInvCache');
ok(/adminApi\('\/api\/admin\/overview-stats'\)/.test(ov), '经营总览每次都重新请求 overview-stats（取时点实时值）');
ok(/const fin = txBlockFin\('ov'\)/.test(ov), '经营总览流入/流出取自它自己区间的 fin（默认跟随顶部，与财务报表同源）');
ok(/d\.generatedAt/.test(ov), '经营总览展示服务端本次生成的 generatedAt（每次刷新都更新）');
ok(!/if \(__ovInvCache/.test(ov), '经营总览取数不再有「缓存命中就跳过请求」分支');
ok(/const key = htmlOf\(inv, ''\)/.test(ov) && /if \(key === __ovKey\) return;/.test(ov),
  '经营总览内容未变时不重绘（不再每 10 秒重画面板）');
ok(/__ovHtml/.test(ov) && /slot\.innerHTML = __ovHtml \|\|/.test(ov),
  '经营总览页面重建时用上次结果瞬时铺底（不闪「正在统计」）');
ok(/if \(key === __ovKey\) return;/.test(ov) && /__ovHtml = htmlOf\(inv, d\.generatedAt\)/.test(ov),
  '只有数据真的变了才重绘并推进「统计至」时间戳');

// —— B) 定时刷新：固定间隔、不因输入中断、保留视图状态 ——
const auto = fnBody(admin, 'startTxAutoRefresh');
ok(!!auto, '存在 startTxAutoRefresh');
ok(/const TX_AUTO_MS = 10000/.test(admin), '自动刷新间隔 10 秒（TX_AUTO_MS）');
ok(/keepView: true/.test(auto), '定时刷新带 keepView（整页重建后保留搜索框焦点与滚动位置）');
ok(!/tagName === 'INPUT'|tagName==='INPUT'/.test(auto), '不再因「输入框聚焦」整轮跳过刷新（统计不再停止更新）');
ok(/document\.hidden/.test(auto) && /visibilitychange/.test(auto), '后台标签页暂停刷新 + 监听 visibilitychange');
ok(/loadTransactionsView\(\{ skipPush: true, keepView: true \}\)/.test(auto), '定时刷新走 skipPush + keepView（不回推镜像、不打断用户）');

const vis = fnBody(admin, 'onTxVisibilityChange');
ok(!!vis && /loadTransactionsView\(\{ skipPush: true, keepView: true \}\)/.test(vis), '切回前台立即补刷一次（无需等待下一个周期）');
const stop = fnBody(admin, 'stopTxAutoRefresh');
ok(/removeEventListener\('visibilitychange'/.test(stop), '离开页面时移除 visibilitychange 监听（防重复绑定与内存泄漏）');

// —— C) 视图状态保留实现 ——
const cap = fnBody(admin, 'captureTxViewState');
const res = fnBody(admin, 'restoreTxViewState');
ok(/selectionStart/.test(cap) && /scrollTop/.test(cap) && /activeElement/.test(cap), 'captureTxViewState 记录焦点 / 光标 / 滚动位置');
ok(/setSelectionRange/.test(res) && /scrollTop/.test(res) && /\.focus\(\)/.test(res), 'restoreTxViewState 原样恢复焦点 / 光标 / 滚动位置');
ok(/#mainBody details/.test(cap) && /\(s\.details \|\| \[\]\)\.forEach/.test(res), '折叠面板（口径说明 / 科目汇总）展开状态跨刷新保留');
ok(/let __txLoadToken = 0/.test(admin) && /if \(tk !== __txLoadToken\) return;/.test(fnBody(admin, 'loadTransactionsView')),
  '并发取数按序号落地：旧响应不会覆盖更新的数据');

// —— D) 区间随「此刻」重算（跨天不掉队） ——
const load = fnBody(admin, 'loadTransactionsView');
ok(!!load, '存在 loadTransactionsView');
ok(/__txRangeMode !== 'all' && __txRangeMode !== 'custom'/.test(load) && /txRangeOf\(__txRangeMode\)/.test(load),
  '每次取数都按快捷模式重算今日/本周/本月/本季度/本年区间');
ok(/__txRangeFrom = r\.from/.test(load) && /__txRangeTo = r\.to/.test(load) && /__txRangeLabel = r\.label/.test(load),
  '区间起止与标签一并刷新（徽标随之更新）');
ok(/const keep = o\.keepView \? captureTxViewState\(\) : null/.test(load) && /restoreTxViewState\(keep\)/.test(load),
  'loadTransactionsView 在整页重建前后保留视图状态');
ok(/markTxRefreshed\(\)/.test(load), '每次取数完成都刷新「最近取数」时间戳');

// —— E) 页头实时徽标 ——
ok(/id="txAutoBadge"/.test(admin) && /实时同步中/.test(admin), '页头提供 txAutoBadge 实时同步徽标');
const mark = fnBody(admin, 'markTxRefreshed');
ok(/最近更新/.test(mark) && /__txOffline/.test(mark), '徽标显示最近更新时刻，离线时明确标注');

// —— F) 广播触发 + 不打断用户 ——
const flow = fnBody(admin, 'scheduleFlowRefresh');
ok(/'transactions'/.test(flow) && /scheduleSyncRender\(\{ skipPush: true, keepView: true \}\)/.test(flow),
  'WS 广播（account_updated / local_flow_updated）触发全局流水刷新且保留用户视图');
ok(/msg\.type === 'account_updated'/.test(admin) && /msg\.type === 'local_flow_updated'/.test(admin),
  '线上用户流水变化与本地会员镜像变化都走广播触发刷新');

// —— G) 服务端接口本身是实时计算（无缓存） ——
const ovHandler = handlerBody(srv, '/api/admin/overview-stats');
ok(!!ovHandler, '服务端存在 GET /api/admin/overview-stats');
ok(/reportTools\.gatherTxRows\(users, localFlow/.test(ovHandler), '经营总览按当前 users + localFlow 实时汇总');
ok(/financialSummary\(all\)/.test(ovHandler), '经营总览流水口径与财务报表同函数（financialSummary）');
ok(/generatedAt: new Date\(\)\.toISOString\(\)/.test(ovHandler), '每次请求都返回新的 generatedAt');
ok(/inv: \{ online, local \}/.test(ovHandler), '库存盘点按线上/本地分别返回当期值');
ok(!/cache|Cache|memo/i.test(ovHandler), 'overview-stats handler 内无任何缓存分支');

// —— H) 全部统计类型都由同一份实时 fin 派生 ——
const tbl = fnBody(admin, 'renderTransactionsTable');
ok(/const finKpi = txBlockFin\('kpi'\)/.test(tbl) && /const finCh = txBlockFin\('ch'\)/.test(tbl) && /const finTop = txBlockFin\('top'\)/.test(tbl), '核心资产净额 / 渠道明细 / TOP / 科目汇总各按自己区间的 fin 派生');
ok(/loadOverviewStats\('finOverviewSlot'\)/.test(tbl), '经营总览挂载在全局流水页顶部插槽并随页面一起重渲染');
ok(!/__txFinCache|__txRowsCache/.test(admin), '流水明细不存在任何整页级缓存');

// —— I) 页面不再「隔几秒整页闪一次」：数据没变就不重建 DOM ——
ok(/function txDataSignature\(/.test(admin) && /let __txSig = null/.test(admin), '存在数据签名 txDataSignature（内容比对）');
ok(/if \(o\.keepView && sig === __txSig && document\.getElementById\('txDetailBody'\)\)/.test(load),
  '软刷新：签名一致且页面已在屏上时直接跳过整页重建');
ok(/loadOverviewStats\('finOverviewSlot'\);[\s\S]{0,120}?return;/.test(load),
  '跳过重建时经营总览仍单独刷新（时点值始终最新）');
ok(!/loadOverviewStats\('finOverviewSlot'\);[\s\S]{0,80}markTxRefreshed/.test(load),
  '无变化时不更新「最近更新」时间戳（否则每 10 秒跳一次字，像在刷新）');
ok(/最近更新/.test(admin) && !/最近取数/.test(admin), '页头徽标语义为「最近更新（数据变更时刻）」而非「最近取数」');
const sync = fnBody(admin, 'scheduleSyncRender');
ok(/currentPage === 'transactions' && document\.getElementById\('txDetailBody'\)/.test(sync),
  '广播触发时全局流水页走软刷新而非 navigateTo 整页重建（避免广播一来就闪）');
ok(/loadTransactionsView\(\{ skipPush: !!\(o && o\.skipPush\), keepView: true \}\)/.test(sync),
  '软刷新沿用广播的 skipPush 语义（不回推本地镜像，防回环）');

// —— J) 选手档案可见性由服务端权威判定（不再自行猜身份） ——
const player = fs.readFileSync(path.join(ROOT, 'js/player.js'), 'utf8');
ok(/const canViewHistory = !!data\.canViewHistory/.test(player), 'web 选手端按 canViewHistory 渲染「最近战绩」');
ok(!/isMe \? `/.test(player) && player.indexOf('仅本人可查看详细战绩') < 0, 'web 非本人整块不渲染，且不留提示文案');
ok(/\(memberNoOrId\) \+ \(token \? '\?token='/.test(player), '档案请求带 token（服务端据此识别本人/管理员）');

// —— K) 四个统计区块都带当前统计期间徽标（可见地表明同一时间口径） ——
const badgeUses = (tbl.match(/blkCtl\(/g) || []).length;
ok(/const blkCtl = \(key\) =>/.test(tbl) && /const blkBadge = \(key\) =>/.test(tbl), '渲染时按区块生成「就地期间控件 + 生效徽标」');
ok(badgeUses >= 4, '核心资产净额 / 收支渠道明细 / TOP 渠道 / 流水明细 标题处均有（独立）期间控件', badgeUses);
ok(/核心资产净额 \$\{blkCtl\('kpi'\)\}/.test(tbl) && /收支渠道明细（各业务维度拆解） \$\{blkCtl\('ch'\)\}/.test(tbl)
  && /收支 TOP 渠道（金额 \/ 数量最大的来源与去向） \$\{blkCtl\('top'\)\}/.test(tbl) && /时间倒序<\/span>\$\{blkCtl\('detail'\)\}/.test(tbl),
  '四个统计区块标题逐个挂上就地期间控件');

console.log(`\n结果: ${pass} 通过, ${fail} 失败`);
if (fail) {
  console.log('失败项:');
  fails.forEach(f => console.log('  - ' + f));
  process.exit(1);
} else {
  console.log('全局流水实时刷新链路 ✅');
}
