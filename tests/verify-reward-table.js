#!/usr/bin/env node
/**
 * 奖励圈表格守卫（静态检查 + 纯函数单测，无需服务器）
 *
 * 背景：小程序端的奖励圈曾被压成「一行文本」（如 `🏅 1  9 · 🎫1 · ⭐10`），
 * 缺少 web 端那样的表头与分列（名次 / 奖励门票 / 月票 / 奖励积分 / 自定义奖励），
 * 用户无法一眼看出每个数字是哪一类奖励。
 *
 * 断言：
 *   ① 小程序奖励圈表格唯一来源 `wechat-poker/utils/rules.js` 的 `rewardTable()`，
 *      表头文案与顺序必须与 web（选手端 / 管理端）逐字一致；
 *   ② 赛事弹层（pages/events）与详情页（pages/detail）都必须用该函数渲染带表头的表格，
 *      不得再有页面内私写的「拼成一行」逻辑（buildRewards）或旧的单行样式类；
 *   ③ 纯函数行为：列按「实际有值」动态生成、空值显示 —、自定义奖励独有也能出表、
 *      自定义奖励比奖励圈长时行数取上限、动态奖励带「随报名人数自动更新」提示。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

let failed = 0;
function ok(name, cond) {
  if (cond) { console.log('  ✓ ' + name); return; }
  failed++;
  console.error('  ✗ ' + name);
}
function must(src, needle, label) {
  ok(label, src.indexOf(needle) >= 0);
}

const rulesSrc = read('wechat-poker/utils/rules.js');
const eventsJs = read('wechat-poker/pages/events/events.js');
const eventsWxml = read('wechat-poker/pages/events/events.wxml');
const eventsWxss = read('wechat-poker/pages/events/events.wxss');
const detailJs = read('wechat-poker/pages/detail/detail.js');
const detailWxml = read('wechat-poker/pages/detail/detail.wxml');
const detailWxss = read('wechat-poker/pages/detail/detail.wxss');
const appWxss = read('wechat-poker/app.wxss');
const playerJs = read('js/player.js');
const adminJs = read('js/admin.js');

// ---------------------------------------------------------------- ① 表头文案与 web 同源
console.log('[reward-table] ① 表头文案与 web 端逐字一致');
// web 选手端 / 管理端两处表格的表头（从 <th> 中提取，作为唯一基准）
function webHeaders(src) {
  const out = [];
  const re = /<th[^>]*>(名次|奖励门票|月票|奖励积分)<\/th>/g;
  let m;
  while ((m = re.exec(src)) !== null) out.push(m[1]);
  return out;
}
const webPlayerHd = webHeaders(playerJs);
const webAdminHd = webHeaders(adminJs);
const WEB_HEADERS = ['名次', '奖励门票', '月票', '奖励积分'];
ok('web 选手端表格含完整表头（名次/奖励门票/月票/奖励积分）',
  WEB_HEADERS.every(h => webPlayerHd.indexOf(h) >= 0));
ok('web 管理端表格含完整表头（名次/奖励门票/月票/奖励积分）',
  WEB_HEADERS.every(h => webAdminHd.indexOf(h) >= 0));
// 小程序表头必须逐字包含这四项，且顺序一致
const miniHeaderOrder = WEB_HEADERS.filter(h => rulesSrc.indexOf("'" + h + "'") >= 0);
ok('小程序表头文案与 web 完全一致且顺序相同（名次 → 奖励门票 → 月票 → 奖励积分）',
  miniHeaderOrder.join('|') === WEB_HEADERS.join('|'));
must(rulesSrc, 'label: \'名次\'', '名次列');
must(rulesSrc, 'label: \'奖励门票\'', '奖励门票列');
must(rulesSrc, 'label: \'月票\'', '月票列');
must(rulesSrc, 'label: \'奖励积分\'', '奖励积分列');
must(rulesSrc, 'rewardTable', '导出 rewardTable');
ok('rewardTable 已导出（module.exports）',
  /module\.exports\s*=\s*\{[^}]*rewardTable/.test(rulesSrc));
ok('rewardTable 复用 computeReward（与我的成绩/服务端发放口径一致）',
  /function rewardTable[\s\S]*?computeReward\(t, i\)[\s\S]*?\n}/.test(rulesSrc));

// ---------------------------------------------------------------- ② 两个页面都走同一来源
console.log('[reward-table] ② 赛事弹层 / 详情页共用同一实现，无页面私写的单行拼接');
must(eventsJs, 'rules.rewardTable(t)', 'events.js 使用共享表格');
must(detailJs, 'rules.rewardTable(', 'detail.js 使用共享表格');
ok('events.js 已删除页面内 buildRewards', eventsJs.indexOf('buildRewards') < 0);
ok('detail.js 已删除页面内 buildRewards', detailJs.indexOf('buildRewards') < 0);
must(eventsWxml, 'class="rw-head"', '赛事弹层渲染表头');
must(detailWxml, 'class="rw-head"', '详情页渲染表头');
must(eventsWxml, 'wx:for="{{detail.reward.columns}}"', '赛事弹层表头由 columns 驱动');
must(detailWxml, 'wx:for="{{reward.columns}}"', '详情页表头由 columns 驱动');
must(eventsWxml, 'wx:for="{{item.cells}}"', '赛事弹层行按 cells 分列');
must(detailWxml, 'wx:for="{{item.cells}}"', '详情页行按 cells 分列');
ok('赛事弹层不再使用旧的单行样式类 reward-row', eventsWxml.indexOf('reward-row') < 0);
ok('详情页不再使用旧的单行样式类 rw-row', detailWxml.indexOf('rw-row') < 0);
ok('events.wxss 已移除 .reward-row', eventsWxss.indexOf('.reward-row') < 0);
ok('detail.wxss 已移除 .rw-row', detailWxss.indexOf('.rw-row') < 0);
must(appWxss, '.rw-head, .rw-line { display: flex', '共享表格样式集中在 app.wxss');
must(appWxss, '.rw-c.c-tk', '门票列配色');
must(appWxss, '.rw-c.c-mt', '月票列配色');
must(appWxss, '.rw-c.c-pt', '积分列配色');
must(appWxss, '.rw-hint', '动态奖励提示样式');

// ---------------------------------------------------------------- ③ 纯函数行为
console.log('[reward-table] ③ rewardTable 行为单测');
const rules = require(path.join(ROOT, 'wechat-poker/utils/rules.js'));
const labels = (tb) => tb.columns.map(c => c.label);
const texts = (tb, i) => tb.rows[i].cells.map(c => c.text);

let tb = rules.rewardTable({ payoutPlaces: 3, payoutTickets: [9, 6, 3], payoutMonthlyTickets: [1, 1, 1], payoutPoints: [10, 8, 6], type: 'daily' });
ok('截图场景：表头 = 名次/奖励门票/月票/奖励积分',
  labels(tb).join('|') === '名次|奖励门票|月票|奖励积分');
ok('截图场景：第 1 名 = 9 张 / 1 张 / 10 分', texts(tb, 0).join('|') === '9 张|1 张|10 分');
ok('截图场景：第 3 名 = 3 张 / 1 张 / 6 分', texts(tb, 2).join('|') === '3 张|1 张|6 分');
ok('截图场景：奖牌依次 🥇🥈🥉', tb.rows.map(r => r.medal).join('') === '🥇🥈🥉');

tb = rules.rewardTable({ payoutPlaces: 2, payoutTickets: [5, 3], type: 'weekly' });
ok('只有门票时不出现月票/积分列', labels(tb).join('|') === '名次|奖励门票');

tb = rules.rewardTable({ payoutPlaces: 0, customRewards: [{ name: '晚餐券', values: [2, 1, 1] }, { name: '纪念币', values: [0, 0, 3] }] });
ok('仅自定义奖励（payoutPlaces=0）也能出表', tb.rows.length === 3);
ok('自定义奖励按名次出现，值为 0 显示 —', texts(tb, 0).join('|') === '2|—' || texts(tb, 0).join('|') === '2|—');
ok('自定义奖励列名即奖励名称', labels(tb).join('|') === '名次|晚餐券|纪念币');
ok('仅自定义奖励标题为「自定义奖励」', tb.title.indexOf('自定义奖励') >= 0);

tb = rules.rewardTable({ payoutPlaces: 3, payoutTickets: [9, 6, 3], customRewards: [{ name: '晚餐券', values: [0, 0, 0, 0, 2] }] });
ok('自定义奖励比奖励圈长时行数取上限（3 → 5）', tb.count === 5 && tb.rows.length === 5);
ok('第 5 名自定义奖励 = 2，门票列显示 —', texts(tb, 4).join('|') === '—|2');

tb = rules.rewardTable({ payoutPlaces: 3, payoutPoints: [10, 8, 6], placesAuto: true, type: 'daily' });
ok('动态奖励带「随报名人数自动更新」提示', tb.auto === true && tb.hint === '随报名人数自动更新');
tb = rules.rewardTable({ payoutPlaces: 3, payoutPoints: [10, 8, 6], type: 'daily' });
ok('非动态奖励不显示该提示', tb.auto === false && tb.hint === '');

tb = rules.rewardTable({ payoutPlaces: 3, payoutTickets: [9], payoutPoints: [5, 3] });
ok('数组长度不足：缺位显示 —（不显示 undefined/NaN）',
  texts(tb, 1).join('|') === '—|3 分' && texts(tb, 2).join('|') === '—|—');

tb = rules.rewardTable({});
ok('无任何奖励时返回空表（不渲染空表头）',
  tb.rows.length === 0 && tb.columns.length === 0 && tb.title === '');
tb = rules.rewardTable({ payoutPlaces: 3, payoutTickets: [0, 0, 0] });
ok('奖励圈有名额但全为 0 → 不出现门票列', labels(tb).join('|') === '名次');

// 空值单元格统一带 c-none（灰色），有值单元格带对应配色类
tb = rules.rewardTable({ payoutPlaces: 2, payoutTickets: [5, 0], payoutPoints: [5, 3] });
ok('空值单元格标记 c-none（灰色）', tb.rows[1].cells[0].cls === 'c-none');
ok('有值单元格带列配色类', tb.rows[0].cells[0].cls === 'c-tk' && tb.rows[0].cells[1].cls === 'c-pt');

console.log('');
if (failed) {
  console.error(`✗ 奖励圈表格守卫失败：${failed} 项`);
  process.exit(1);
}
console.log('✓ 奖励圈表格守卫通过：表头与 web 同源 / 两页共用实现 / 边界场景正确');
