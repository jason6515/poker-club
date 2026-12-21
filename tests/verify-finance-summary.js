// 无需服务器：require server/report-tools 纯函数断言；另静态校验前端已支持日/周/月/季度/年/自定义。
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
let pass = 0, fail = 0;
const fails = [];
function ok(cond, msg, extra) {
  if (cond) { pass++; }
  else { fail++; fails.push(msg + (extra ? ' → ' + JSON.stringify(extra) : '')); console.log('✗ ' + msg + (extra ? ' → ' + JSON.stringify(extra) : '')); }
}

const rt = require('../server/report-tools');
const admin = fs.readFileSync(path.join(ROOT, 'js/admin.js'), 'utf8');

// —— A) financialSummary 科目汇总 ——
const rows = [
  { type: 'recharge', typeLabel: '充值', amount: 500, ticketCount: 0 },
  { type: 'ticket_exchange', typeLabel: '余额兑换门票', amount: -200, ticketCount: 3 }, // 余额→门票
  { type: 'ticket_award', typeLabel: '奖励门票', amount: 0, ticketCount: 4 },
  { type: 'ticket_use', typeLabel: '使用门票', amount: 0, ticketCount: -2 },
  { type: 'rebuy', typeLabel: 'Rebuy', amount: 0, ticketCount: -1 },
  { type: 'monthly_ticket_award', typeLabel: '奖励月票', amount: 0, ticketCount: 2 },
  { type: 'monthly_ticket_use', typeLabel: '使用月票', amount: 0, ticketCount: -1 },
  { type: 'champion_card_award', typeLabel: '冠军卡', amount: 0, ticketCount: 1 },
  { type: 'champion_card_use', typeLabel: '使用冠军卡', amount: 0, ticketCount: 0 }, // 新版本冠军卡流水不带数量
  { type: 'points_award', typeLabel: '奖励积分', amount: 0, ticketCount: 0, points: 40 },
  { type: 'points_award', typeLabel: '奖励积分', amount: 0, ticketCount: 0, points: 15 },
  { type: 'invitation_issue', typeLabel: '邀请函', amount: 0, ticketCount: 0 },
  { type: 'invitation_use', typeLabel: '使用邀请函', amount: 0, ticketCount: 0 },
];
const fin = rt.financialSummary(rows);
ok(fin.count === 13, '总笔数 13', fin.count);
ok(fin.balanceIn === 500 && fin.balanceOut === 200 && fin.balanceNet === 300, '余额：收入 500 / 支出 200 / 净额 300', { i: fin.balanceIn, o: fin.balanceOut, n: fin.balanceNet });
ok(fin.recharge === 500, '充值合计 500', fin.recharge);
// 门票：兑换 +3、奖励 +4、报名 -2、Rebuy -1 → 流入 7 流出 3 净 4
ok(fin.ticketIn === 7 && fin.ticketOut === 3 && fin.ticketNet === 4, '门票 流入 7 / 流出 3 / 净 4', { i: fin.ticketIn, o: fin.ticketOut, n: fin.ticketNet });
ok(fin.monthlyIn === 2 && fin.monthlyOut === 1 && fin.monthlyNet === 1, '月票 流入 2 / 流出 1 / 净 1', { i: fin.monthlyIn, o: fin.monthlyOut, n: fin.monthlyNet });
ok(fin.points === 55, '奖励积分 55（points 字段精确汇总）', fin.points);
ok(fin.invitationIssue === 1 && fin.invitationUse === 1 && fin.invitationRefund === 0, '邀请函 发放 1 / 使用 1 / 返还 0', { issue: fin.invitationIssue, use: fin.invitationUse });
ok(Array.isArray(fin.groups) && fin.groups.length === 12, '按科目分组 12 组（两笔奖励积分并入一组）', fin.groups.length);

// —— B) 服务端全局流水支持 from/to 日期筛选 ——
ok(/global-transactions/.test(fs.readFileSync(path.join(ROOT, 'server/sync-server.js'), 'utf8'))
  && /searchParams\.get\('from'\)/.test(fs.readFileSync(path.join(ROOT, 'server/sync-server.js'), 'utf8'))
  && /searchParams\.get\('to'\)/.test(fs.readFileSync(path.join(ROOT, 'server/sync-server.js'), 'utf8'))
  && /financialSummary\(/.test(fs.readFileSync(path.join(ROOT, 'server/sync-server.js'), 'utf8')), '服务端 global-transactions 支持 from/to 并返回财务报表汇总');

// —— C) 前端区间入口（全部/日/周/月/季度/年/自定义 + 汇总口径说明）——
ok(['all', 'today', 'week', 'month', 'quarter', 'year', 'custom'].every(m => admin.includes(`chip('${m}',`))
  && admin.includes('function setTxRange(') && admin.includes('function setTxRangeCustom('), '前端提供 全部/今日/本周/本月/本季度/本年/自定义 快捷筛选');
ok(admin.includes('财务口径与计算公式') && admin.includes('TX_FINANCE_NOTES'), '页面展示财务口径与计算公式说明');
ok(admin.includes('按类型（科目）汇总') && admin.includes('冠军卡净变动') && admin.includes('奖励积分合计'), '页面含科目汇总（冠军卡/积分等）');
ok(admin.includes('导出报表 CSV') && admin.includes('统计期间'), '导出报表带统计期间与汇总');

// —— D) 第三十九轮：全局流水页 UI 改版 ——
ok(admin.includes('全部来源') && admin.includes('__txFilter.src') && admin.includes('function resetTxFilter()'), '提供来源（线上/本地）筛选与重置筛选');
ok(admin.includes('服务器暂不可达') && admin.includes('__txOffline'), '离线兜底时有明确提示标记');
ok(admin.includes("txAssetCell(r)") && admin.includes("txMoneyCell(r.amount || 0)") && admin.includes('tx-detail-scroll'), '明细按科目渲染资产/金额列并置于可滚动容器');
ok(admin.includes('txAssetSplit') && admin.includes("'月票变动'") && admin.includes("'冠军卡变动'") && admin.includes("'积分'"), 'CSV 导出拆分为 门票/月票/冠军卡/积分 独立列');
ok(admin.includes('const txTypeMap = GLOBAL_TX_LABELS') && admin.includes('const txTypeMap2 = GLOBAL_TX_LABELS') && admin.includes('const txTypeMap3 = GLOBAL_TX_LABELS'), '全站流水类型标签收敛为 GLOBAL_TX_LABELS 同源别名');
ok(!/const txTypeMap\d*\s*=\s*\{[^}]*recharge:[^}]*\}/.test(admin), '不再有内联重复的 txTypeMap 常量（防漂移）');

// —— E) 第三十九轮：服务端定时报表（HTML/CSV）对齐财务口径 ——
const rtSrc = fs.readFileSync(path.join(ROOT, 'server/report-tools.js'), 'utf8');
ok(/financialSummary\(rows\)/.test(rtSrc) && rtSrc.includes('REPORT_NOTES'), '报表 HTML 改用 financialSummary 汇总并含口径脚注');
const html = rt.buildReportHtml(rows, { clubName: '测试俱乐部', timeRange: '全部', generatedAt: new Date().toISOString() });
ok(html.includes('门票净变动（张）') && html.includes('月票净变动（张）') && html.includes('冠军卡净变动（张）') && html.includes('奖励积分合计'), '报表 HTML 汇总卡片覆盖 门票/月票/冠军卡/积分');
ok(html.includes('财务口径与计算公式') && html.includes('流水明细'), '报表 HTML 含口径说明与明细表');
const csv = rt.buildReportCsv(rows);
ok(csv.includes('门票变动(张)') && csv.includes('月票变动') && csv.includes('冠军卡变动') && csv.includes('奖励积分合计'), '报表 CSV 页眉含分科目列与汇总');

// —— F) 收支渠道细分（区分 充值/管理员发放/奖励/兑换/报名 等） + 双端同构 ——
const chFind = (asset, dir, label) => (fin.channels || []).find(e => e.asset === asset && e.dir === dir && e.label === label);
ok(chFind('money', 'in', '充值') && chFind('money', 'in', '充值').amount === 500, '渠道：余额收入·充值 ¥500');
ok(chFind('money', 'out', '余额兑换门票') && chFind('money', 'out', '余额兑换门票').amount === -200, '渠道：余额支出·兑换门票 -¥200');
ok(chFind('ticket', 'in', '奖励门票') && chFind('ticket', 'in', '奖励门票').qty === 4, '渠道：门票流入·奖励门票 +4');
ok(chFind('ticket', 'in', '余额兑换门票') && chFind('ticket', 'in', '余额兑换门票').qty === 3, '渠道：门票流入·余额兑换 +3');
ok(chFind('ticket', 'out', 'Rebuy') && chFind('ticket', 'out', 'Rebuy').qty === -1, '渠道：门票流出·Rebuy -1');
ok(chFind('monthly', 'in', '奖励月票') && chFind('monthly', 'in', '奖励月票').qty === 2, '渠道：月票流入·奖励月票 +2');
ok(chFind('champion', 'in', '日常赛冠军奖励') && chFind('champion', 'in', '日常赛冠军奖励').qty === 1, '渠道：冠军卡流入·冠军奖励 +1');
ok(chFind('points', 'in', '名次奖励积分') && chFind('points', 'in', '名次奖励积分').qty === 55 && chFind('points', 'in', '名次奖励积分').count === 2, '渠道：积分·名次奖励 55 分 / 2 笔');
ok(chFind('invitation', 'in', '发放') && chFind('invitation', 'in', '报名核销'), '渠道：邀请函 发放 / 报名核销 笔数');
ok((fin.channels || []).length === 12, '渠道行数 12（余额2/门票4/月票2/冠军卡1/积分1/邀请函2）', fin.channels.length);
// 渠道自洽：余额 收入合计 = balanceIn、支出绝对和 = balanceOut
const moneyIn = fin.channels.filter(c => c.asset === 'money' && c.dir === 'in').reduce((s, c) => s + c.amount, 0);
const moneyOut = Math.abs(fin.channels.filter(c => c.asset === 'money' && c.dir === 'out').reduce((s, c) => s + c.amount, 0));
ok(moneyIn === fin.balanceIn && moneyOut === fin.balanceOut, '渠道与科目自洽（余额收入/支出合计一致）', { moneyIn, moneyOut, in: fin.balanceIn, out: fin.balanceOut });

// 前端离线镜像 clientTxFin 与服务端 financialSummary 同构（vm 抽取函数体对拍）
const vm = require('vm');
function extractFn(src, name, afterName) {
  const s = src.indexOf('function ' + name + '(');
  const e = src.indexOf('function ' + afterName + '(');
  return src.slice(s, e < 0 ? src.length : e);
}
const sandbox = { globalTxLabel: (t) => t };
const fnCode = '(function(){\n' + extractFn(admin, 'clientTxFin', 'inTxRange') + 'return clientTxFin;\n})()';
const clientFin = vm.runInNewContext(fnCode, sandbox)(rows);
ok(clientFin && Array.isArray(clientFin.channels) && clientFin.channels.length === fin.channels.length, '前端镜像 clientTxFin 同样产出渠道细分');
ok(JSON.stringify(clientFin.channels) === JSON.stringify(fin.channels), 'clientTxFin 与 financialSummary 渠道明细逐字一致（同构防漂移）');
ok(clientFin.balanceNet === fin.balanceNet && clientFin.ticketNet === fin.ticketNet && clientFin.points === fin.points, '镜像汇总口径一致');

// 页面与导出已带渠道明细
ok(admin.includes('收支渠道明细') && admin.includes('txChannelHtml') && admin.includes('txChannelCsvRows'), '全局流水页提供收支渠道明细表并支持 CSV 渠道段');
ok(rtSrc.includes('收支渠道明细') && rtSrc.includes('s.channels'), '服务端报表含渠道明细（HTML/CSV）');

// —— G) R41→经营总览（累计+库存，已移入全局流水页）+ 交付文档 ——
const srv = fs.readFileSync(path.join(ROOT, 'server/sync-server.js'), 'utf8');
ok(srv.includes('/api/admin/overview-stats') && srv.includes('inviteUnused') && srv.includes('financialSummary(all)'), '服务端提供经营总览接口（累计流水 + 库存盘点）');
ok(admin.includes('loadOverviewStats') && admin.includes('经营总览') && admin.includes('当前未使用门票') && admin.includes('统计期间：') && admin.includes('参赛消耗'), '全局流水页经营总览覆盖 发放/奖励/充值/参赛消耗/未使用 统计，且随统计期间联动');
ok(admin.includes("finOverviewSlot"), '总览面板挂在全局流水页顶部插槽');
ok(fs.existsSync(path.join(ROOT, 'docs/产品文档.md')) && fs.existsSync(path.join(ROOT, 'docs/使用手册.md')), '交付文档存在（产品文档 + 使用手册）');

// —— H) 全局流水明细搜索框（增量刷新 + 防输入打断） + 管理员手机号绑定 ——
ok(admin.includes('id="txSearchKw"') && admin.includes('function txFilteredRows()') && admin.includes('function applyTxDetailFilter()') && admin.includes('function bindTxDetailControls()'), '流水明细提供搜索框并增量刷新（不重建整页）');
ok(admin.includes('id="txDetailBody"') && admin.includes('txRowsHtml'), '明细表体独立容器，搜索仅刷新表格区域');
ok(!/oninput="__txFilter\.kw=this\.value;renderTransactionsTable/.test(admin), '已移除旧式“每次按键重建整页”的搜索绑定（焦点/输入法不再被打断）');
ok(admin.includes("txFilteredRows()") && admin.includes('showBindAdminPhoneModal'), '导出与页面共用同一筛选口径');
ok(srv.includes('findAdminByAccount') && srv.includes('/api/admin/bind-phone') && srv.includes('adminPhoneConflict') && /findAdminByAccount\(acc\)/.test(srv), '服务端支持 用户名/手机号 登录与绑定（含冲突/格式校验）');
const idx = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
ok(idx.includes('用户名 / 手机号') && idx.includes('adminPhone') && admin.includes('showMyPhoneModal') && admin.includes("'/api/admin/bind-phone'"), '登录页与后台提供手机号登录/绑定入口');

console.log(`\n结果: ${pass} 通过, ${fail} 失败`);
if (fail) {
  console.log('失败项:');
  fails.forEach(f => console.log('  - ' + f));
  process.exit(1);
} else {
  console.log('财务报表汇总与日期筛选链路 ✅');
}
