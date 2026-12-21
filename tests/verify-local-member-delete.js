#!/usr/bin/env node
/**
 * 本地会员删除链路的回归守卫（静态 + 纯函数单测，无需服务器）
 *
 * 背景：电脑端后台「本地会员」删除后刷新又出现（实测 bug）。链路是——
 *   浏览器 localStorage 是本地会员的主数据，服务器 localFlow 只是镜像；
 *   删除若没把镜像推上去，之后任何一次「拉取合并」都会用服务器旧镜像把会员复活。
 *
 * 检查项：
 *   ① 本地会员变动必须触发镜像推送（store 事件 → admin 监听 → 防抖推送），不能只依赖操作日志链路
 *   ② 「未推送改动」标记要能跨刷新（localStorage），启动时补推，避免删完就刷新丢掉这次删除
 *   ③ 拉取合并前若存在未推送改动，必须先推送
 *   ④ 判定函数 shouldPushLocalFlow 的四种场景（单测）
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

const adm = read('js/admin.js');
const sto = read('js/store.js');

let failed = 0;
function ok(name, cond) {
  if (cond) { console.log('  ✓ ' + name); return; }
  failed++;
  console.error('  ✗ ' + name);
}
function must(src, needle, label) { ok(label, src.indexOf(needle) >= 0); }

console.log('[local-member] ① 本地会员变动 → 推送镜像');
must(sto, 'poker:local-members-changed', 'store：会员变动派发事件（新增/删除/编辑/充值/发票…）');
must(adm, "window.addEventListener('poker:local-members-changed'", 'admin：监听该事件');
ok('监听回调会标记待推送 + 调度推送',
  /poker:local-members-changed', \(\) => \{ markLocalFlowDirty\(\); scheduleLocalFlowSync\(\); \}/.test(adm));
must(adm, "markLocalFlowDirty();\n    scheduleLocalFlowSync();", 'logLocalOp 同样标记待推送（操作性改动也覆盖）');

console.log('[local-member] ② 未推送标记跨刷新 + 启动补推');
must(adm, "const LOCAL_FLOW_DIRTY_KEY = 'poker_local_flow_dirty'", '未推送标记落 localStorage');
must(adm, "function isLocalFlowDirty()", '读取未推送标记');
ok('启动时补推未推送的改动',
  /DOMContentLoaded', \(\) => \{ if \(isLocalFlowDirty\(\)\) scheduleLocalFlowSync\(\); \}/.test(adm));
must(adm, 'clearLocalFlowDirty();', '推送成功后清除标记');

console.log('[local-member] ③ 拉取前先推送');
ok('pullLocalFlowFromServer 开头先判未推送改动',
  /async function pullLocalFlowFromServer\(\) \{\n  [^\n]*\n  if \(isLocalFlowDirty\(\)\) \{ await syncLocalFlowToServer\(\); return; \}/.test(adm));

console.log('[local-member] ④ shouldPushLocalFlow 场景单测');
const m = adm.match(/function shouldPushLocalFlow\([\s\S]*?\n\}/);
if (!m) {
  ok('存在 shouldPushLocalFlow 函数', false);
} else {
  ok('存在 shouldPushLocalFlow 函数', true);
  // eslint-disable-next-line no-eval
  const fn = eval('(' + m[0] + ')');
  ok('新设备（无数据、未推送过、无改动）→ 拉取（false）', fn(0, 0, false, false) === false);
  ok('有会员数据 → 推送（true）', fn(1, 0, false, false) === true);
  ok('只有流水数据 → 推送（true）', fn(0, 3, false, false) === true);
  ok('★删空会员（有本机改动）→ 推送（true，不得误判为新设备）', fn(0, 0, false, true) === true);
  ok('★删空会员（曾推送成功过）→ 推送（true）', fn(0, 0, true, false) === true);
}

if (failed) {
  console.error('\n❌ 本地会员删除链路守卫失败 ' + failed + ' 项');
  process.exit(1);
}
console.log('\n✅ 本地会员删除链路守卫通过（推送链路 / 跨刷新补推 / 拉取前先推送 / 判定函数场景）');
