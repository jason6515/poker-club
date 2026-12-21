#!/usr/bin/parse
/**
 * - 扫描 store.js / server 中所有 addTransaction / addUserTransaction 的 type 值
 * - 断言每个"用户可见流水类型"都在 admin.js / player.js 的 txTypeMap 中有中文标签
 * - 防止新增流水类型后漏标，导致流水页显示原始英文 type（如早前的 points_award 漏标）
 *
 * 纯静态检查，无需启动服务器。退出码 0=通过，1=失败。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

const storeJs = read('js/store.js');
const serverJs = read('server/sync-server.js');
const adminJs = read('js/admin.js');
const playerJs = read('js/player.js');

let pass = 0, fail = 0;
const log = (ok, msg) => {
  if (ok) { pass++; console.log('  ✓ ' + msg); }
  else { fail++; console.log('  ✗ ' + msg); }
};

// 1) 提取所有被写入的流水 type（addTransaction / addUserTransaction 调用处）
const usedTypes = new Set();
const usedSrc = storeJs + '\n' + serverJs;
// 只在 addTransaction / addUserTransaction 调用点附近收集 type（避免把配置对象的 type: 'password' 等误当流水类型）
const usedRe = /type:\s*'([a-z_]+)'/g;
const callRe = /add(?:User)?Transaction\(/g;
let cm;
while ((cm = callRe.exec(usedSrc)) !== null) {
  const seg = usedSrc.slice(cm.index, cm.index + 600);
  let tm;
  while ((tm = usedRe.exec(seg)) !== null) usedTypes.add(tm[1]);
}

// 2) 提取前端所有 txTypeMap 的中文标签键（含微信小程序端共享标签表 utils/txlabels.js）
const miniLabelsJs = read('wechat-poker/utils/txlabels.js');
const labelSources = adminJs + '\n' + playerJs + '\n' + miniLabelsJs;
const labelKeys = new Set();
const labelRe = /([a-z_]+):\s*'(?:奖励|发放|扣减|充值|报名|退赛|退赛退款|使用|返还|兑换|Rebuy|Addon|新用户|积分|门票|月票|周票|冠军卡|邀请函|人工|消费)[^']*'/g;
while ((m = labelRe.exec(labelSources)) !== null) labelKeys.add(m[1]);
// 兜底：直接抓 txTypeMap 内所有 `key: '中文'` 形式
const mapRe = /([a-z_]+):\s*'[^']+'/g;
while ((m = mapRe.exec(labelSources)) !== null) {
  // 仅采纳像流水类型的蛇形键（避免 name:/label: 等误抓）
  if (/^[a-z]+(_[a-z]+)+$/.test(m[1])) labelKeys.add(m[1]);
}

// 3) 非流水类型：WS 消息/广播事件名。服务端也有 `broadcast({type:'…'})` 这类写法，
//    与「用户可见流水」无关，必须排除——新增广播事件时记得同步加到这里。
const INTERNAL = new Set([
  'account_updated', 'config_updated', 'data_updated', 'members_updated',
  'state_snapshot', 'welcome', 'qr_login_success', 'local_flow_updated',
  'tournament_deleted', 'tournament_changed', 'whitelist_updated', 'data_reset',
  'request_state', 'register', 'error', 'open', 'close',
]);

console.log('########## verify-txtypes-complete.js ##########');
console.log('检测到流水 type 共 ' + usedTypes.size + ' 种；前端标签键共 ' + labelKeys.size + ' 种');

let missing = [];
for (const t of [...usedTypes].sort()) {
  if (INTERNAL.has(t)) continue;
  const has = labelKeys.has(t);
  if (!has) missing.push(t);
  log(has, `流水类型 '${t}' 在前端有中文标签`);
}

// 3b) 小程序端共享标签表必须**独立**覆盖全部流水类型。
// 上面只要求「任一端有标签」，而小程序的映射曾经漏键 → 界面直接显示英文 key（如 ticket_issue），故按端单独校验。
const miniKeys = new Set();
{
  const re = /([a-z_]+)\s*:\s*'[^']+'/g;
  let x;
  while ((x = re.exec(miniLabelsJs))) if (/^[a-z][a-z_]*$/.test(x[1])) miniKeys.add(x[1]);
}
const miniMissing = [...usedTypes].sort().filter(t => !INTERNAL.has(t) && !miniKeys.has(t));
log(miniMissing.length === 0, '微信小程序 utils/txlabels.js 独立覆盖全部流水类型'
  + (miniMissing.length ? '（缺失: ' + miniMissing.join(', ') + '）' : ''));

// 4) 重点断言：points_award / champion_card_award / champion_card_use 必须存在
for (const t of ['points_award', 'champion_card_award', 'champion_card_use']) {
  log(labelKeys.has(t), `关键流水类型 '${t}' 已标注（积分/冠军卡机制）`);
  if (!labelKeys.has(t) && !missing.includes(t)) missing.push(t);
}

// 5) 第三十七轮：服务端流水报表标签表（server/report-tools.js TX_TYPE_LABELS）必须同样全量覆盖
//    —— 服务端 gatherTxRows 直接带 typeLabel 返回，若该表缺键全局流水/报表会回退显示英文 key
let reportTools = null;
try { reportTools = require('../server/report-tools'); } catch (e) { /* 模块加载失败时按静态扫描兜底 */ }
if (reportTools && reportTools.TX_TYPE_LABELS) {
  const rtMissing = [...usedTypes].sort().filter(t =>
    !INTERNAL.has(t) && !(t in reportTools.TX_TYPE_LABELS));
  log(rtMissing.length === 0, '服务端报表标签表 TX_TYPE_LABELS 覆盖全部流水类型'
    + (rtMissing.length ? '（缺失: ' + rtMissing.join(', ') + '）' : ''));
  // 口语化短标签校验（用户明确要求：直接显示「冠军卡 / 邀请函」等中文，不要英文 key）
  const want = {
    champion_card_award: '冠军卡', champion_card_use: '使用冠军卡',
    invitation_issue: '邀请函', invitation_use: '使用邀请函', invitation_refund: '返还邀请函',
    points_award: '奖励积分', ticket_award: '奖励门票', monthly_ticket_award: '奖励月票',
  };
  let rtBad = [];
  for (const k of Object.keys(want)) {
    if (reportTools.TX_TYPE_LABELS[k] !== want[k]) rtBad.push(`${k}=${reportTools.TX_TYPE_LABELS[k]}`);
  }
  log(rtBad.length === 0, '服务端标签口语化短名正确（冠军卡/邀请函/奖励积分…）' + (rtBad.length ? ' → ' + rtBad.join('; ') : ''));
} else {
  log(false, 'server/report-tools.js 可加载且导出 TX_TYPE_LABELS');
}

console.log(`\n结果: ${pass} 通过, ${fail} 失败`);
if (fail > 0) {
  console.log('缺失标签的流水类型: ' + missing.join(', '));
  process.exit(1);
}
process.exit(0);
