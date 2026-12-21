#!/usr/bin/env node
/**
 * 跨端同步一致性守卫（静态检查，无需服务器）
 *
 * 覆盖本轮修复的三类跨端不一致：
 *   ① 管理端 HTTP 兜底镜像（/api/admin/mirror）写入后必须广播 —— 否则发起端断 WebSocket 时
 *      电脑端后台 / 大屏 / 选手端不会刷新（曾出现：手机上开始比赛，电脑端毫无反应）。
 *   ② 免票白名单同步（/api/admin/whitelist-sync）必须广播 whitelist_updated，且服务端要补齐
 *      id / memberSource —— 否则各端白名单不一致，且缺 id 的条目在电脑端无法编辑删除。
 *   ③ 流水零限制：服务端会员流水接口与网页「我的流水」都不得按条数截断。
 *   ④ 流水顺序：服务端已按「新→旧」存放，UI 层不得再 reverse（曾把小程序的「我的流水」翻成旧→新）。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

const srv = read('server/sync-server.js');
const adm = read('js/admin.js');
const sto = read('js/store.js');
const player = read('js/player.js');
const mine = read('wechat-poker/pages/mine/mine.js');

let failed = 0;
function ok(name, cond) {
  if (cond) { console.log('  ✓ ' + name); return; }
  failed++;
  console.error('  ✗ ' + name);
}
function must(src, needle, label) {
  ok(label, src.indexOf(needle) >= 0);
}

console.log('[cross-end] ① HTTP 兜底镜像写入后广播');
// mirror 端点内必须有广播（截取该 handler 段落做局部断言，避免命中别处的 broadcast）
const mirrorAt = srv.indexOf("pathname === '/api/admin/mirror'");
const mirrorBlock = mirrorAt >= 0 ? srv.slice(mirrorAt, mirrorAt + 1800) : '';
ok('找到 /api/admin/mirror handler', mirrorAt >= 0);
must(mirrorBlock, "_from: 'http-mirror'", 'mirror handler 内广播（data_updated / tournament_deleted）');
ok('mirror 广播 data_updated', /broadcast\(\{ type: 'data_updated'/.test(mirrorBlock));
ok('mirror 广播 tournament_deleted', /broadcast\(\{ type: 'tournament_deleted', id/.test(mirrorBlock));
ok('mirror 删除后清理 activeIdMirror', /if \(activeIdMirror === id\) activeIdMirror = null;/.test(mirrorBlock));

console.log('[cross-end] ② 白名单同步广播 + 字段归一化');
const wlAt = srv.indexOf("pathname === '/api/admin/whitelist-sync'");
const wlBlock = wlAt >= 0 ? srv.slice(wlAt, wlAt + 2200) : '';
ok('找到 /api/admin/whitelist-sync handler', wlAt >= 0);
ok('写完广播 whitelist_updated', /broadcast\(\{ type: 'whitelist_updated'/.test(wlBlock));
ok('补齐缺失 id', /if \(!o\.id\) o\.id = genId\('wl'\)/.test(wlBlock));
ok('补齐缺失 memberSource', /if \(!o\.memberSource\) o\.memberSource = /.test(wlBlock));
must(adm, "msg.type === 'whitelist_updated'", '电脑端订阅 whitelist_updated');
must(adm, 'async function pullWhitelistFromServer', '电脑端拉取白名单函数');
ok('电脑端防自己回声', /msg\.origin === ADMIN_CLIENT_ID\) return;[\s\S]{0,80}?pullWhitelistFromServer\(\)/.test(adm));
must(adm, 'let __whitelistPending = false', '电脑端「本地改动未推送」标记（避免被远端旧数据覆盖）');
must(adm, 'clientId: ADMIN_CLIENT_ID', '白名单推送带发起端标识');

console.log('[cross-end] ③ 流水零限制（不按条数截断）');
ok('服务端会员流水接口不截断', !/\(?\s*user\.transactions\s*(?:\|\|\s*\[\])?\s*\)?\.slice\(\s*0\s*,/.test(srv));
// 「返回全部」的语义未变：仍是该用户的全量流水（零截断）；只是店长身份会按本店过滤（门店行权限），超管不经过滤。
must(srv, 'const list = txScope', '服务端会员流水接口按身份取数（店长限本店、其余返回全部）');
ok('服务端会员流水接口返回全量（无 slice 截断）', /transactions: list,/.test(srv));
ok('网页端我的流水不截断', !/\(user\.transactions \|\| \[\]\)\.slice\(\s*0\s*,/.test(player));

console.log('[cross-end] ④ 流水顺序：UI 不得再翻转');
ok('小程序「我的流水」无 reverse', !/transactions \|\| \[\]\)\.slice\(\)\.reverse\(\)/.test(mine));
ok('小程序「我的流水」显式按时间倒序', /sort\(\(a, b\) => \{[\s\S]{0,160}?return tb - ta;/.test(mine));

console.log('[cross-end] ⑤ 本地会员删除不得被服务器旧镜像复活');
must(sto, 'poker:local-members-changed', 'store：本地会员变动即通知管理端（新增/删除/编辑/充值…）');
must(adm, "window.addEventListener('poker:local-members-changed'", '管理端订阅该事件并推送镜像');
must(adm, 'let __localFlowPending = false', '管理端：未推送改动标记');
must(adm, 'if (isLocalFlowDirty()) { await syncLocalFlowToServer(); return; }', '拉取合并前先推送未推送改动');
must(adm, "const LOCAL_FLOW_DIRTY_KEY = 'poker_local_flow_dirty'", '未推送标记跨刷新持久化');
must(adm, "const LOCAL_FLOW_SYNCED_KEY = 'poker_local_flow_synced'", '「本机曾推送成功」标记');
ok('空数据保护不再无条件拦截空推送（删空本地会员后必须推空）',
  !/if \(members\.length === 0 && txs\.length === 0\) \{/.test(adm));

if (failed) {
  console.error('\n❌ 跨端同步一致性守卫失败 ' + failed + ' 项');
  process.exit(1);
}
console.log('\n✅ 跨端同步一致性守卫通过（镜像广播 / 白名单广播与归一化 / 流水零限制 / 流水顺序）');
