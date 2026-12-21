/**
 * 守卫：静态资源版本化 / 前端版本自检 / 会话失效停摆 / 置顶筛选栏
 * ---------------------------------------------------------------
 * 背景（2026-09-20 事故）：
 *  1) 服务器换了新前端，用户浏览器还跑着旧 admin.js —— 表现为「页面一直在刷新（旧版每 10 秒重建 DOM）」
 *     且「筛选改了没生效」。修法：HTML 里 js/css 引用自动带构建指纹 ?v=<build>，
 *     页面再用 X-Poker-Build 响应头自检并**只提示不自动刷新**。
 *  2) 会话失效后，登录层之上仍有广播/定时在跑 —— 观感也是「登录页一直在刷新」。
 *     修法：__realtimePaused 闸门 + 断开 WS + 停定时器。
 *  3) 「全局流水」五个模块的独立期间筛选器必须集中在置顶筛选栏里。
 *
 * 全部为静态断言，不需要服务器。
 */
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

let pass = 0, fail = 0;
const fails = [];
function ok(cond, label, extra) {
  if (cond) { pass++; console.log('  \u2713 ' + label); }
  else { fail++; fails.push(label); console.log('  \u2717 ' + label + (extra !== undefined ? '  → ' + JSON.stringify(extra) : '')); }
}
// 取某个函数体（从声明到下一个顶层 }）
function fnBody(src, name) {
  const re = new RegExp('(?:^|\\n)(?:async )?function ' + name + '\\s*\\(');
  const m = re.exec(src);
  if (!m) return '';
  const start = m.index;
  const tail = src.slice(start);
  const end = tail.search(/\n\}/);
  return end < 0 ? tail : tail.slice(0, end + 2);
}

const server = read('server/sync-server.js');
const admin = read('js/admin.js');
const css = read('css/admin.css');
const html = read('index.html');

console.log('\n[1] 服务端静态资源：内存缓存 / 构建指纹 / gzip / Content-Length');
ok(/const STATIC_CACHE = new Map\(\)/.test(server), '存在内存缓存 STATIC_CACHE');
const rd = fnBody(server, 'readStatic');
ok(!!rd, '存在 readStatic');
ok(/hit\.mtimeMs === st\.mtimeMs && hit\.size === st\.size/.test(rd), 'readStatic 按 mtime+size 判定缓存是否可用（文件改动即失效）');
ok(/STATIC_CACHE\.set\(filePath, entry\)/.test(rd), 'readStatic 回填缓存');
const bi = fnBody(server, 'computeBuildId');
ok(!!bi, '存在 computeBuildId（构建指纹）');
ok(/'js', 'css'/.test(bi) && /createHash\('sha1'\)/.test(bi), '构建指纹覆盖 js/ 与 css/ 的文件名+体积+修改时间');
const rh = fnBody(server, 'renderHtml');
ok(!!rh, '存在 renderHtml（HTML 注入）');
ok(/\?v=' \+ build/.test(rh), 'renderHtml 给 js/css 引用追加 ?v=<build>');
ok(/__POKER_BUILD__/.test(rh), 'renderHtml 注入 window.__POKER_BUILD__（供前端自检）');
const ss = fnBody(server, 'serveStatic');
ok(!!ss, '存在 serveStatic');
ok(/headers\['ETag'\]/.test(ss), 'serveStatic 下发 ETag');
ok(/headers\['X-Poker-Build'\] = build/.test(ss), 'serveStatic 下发 X-Poker-Build（前端版本自检依据）');
ok(/headers\['Content-Length'\] = body\.length/.test(ss), 'serveStatic 显式 Content-Length（不再依赖 chunked）');
ok(/zlib\.gzipSync/.test(ss) && /Content-Encoding'\] = 'gzip'/.test(ss), 'serveStatic 对文本资源启用 gzip');
ok(/max-age=31536000, immutable/.test(ss), '带正确 ?v= 的静态资源可长缓存（版本变化即换 URL）');
ok(/url\.searchParams\.get\('v'\)/.test(ss), 'serveStatic 校验 ?v= 是否等于当前构建指纹');
ok(/if \(req\.method === 'HEAD'\) return res\.end\(\)/.test(ss), 'HEAD 请求不返回 body（版本探测开销最小）');
ok(!/function serveStatic[\s\S]{0,3000}?\n    fs\.readFile\(/.test(server), 'serveStatic 不再直接 fs.readFile（统一走缓存层）');

console.log('\n[2] 前端版本自检：只提示、绝不自动刷新');
ok(/const FRONT_BUILD = .*window\.__POKER_BUILD__/.test(admin), '前端读取 window.__POKER_BUILD__');
const cf = fnBody(admin, 'checkFrontendVersion');
ok(!!cf, '存在 checkFrontendVersion');
ok(/method: 'HEAD'/.test(cf) && /X-Poker-Build/.test(cf), '自检用 HEAD + X-Poker-Build 响应头比对');
ok(/srv !== FRONT_BUILD/.test(cf), '版本不一致才提示');
const sb = fnBody(admin, 'showUpdateBanner');
ok(!!sb, '存在 showUpdateBanner');
ok(/feUpdateBtn/.test(sb) && /btn\.onclick = reloadNow/.test(sb), '提示条提供「立即更新」按钮（用户点击才刷新）');
ok(/setInterval\(checkFrontendVersion, 120000\)/.test(admin), '每 2 分钟自检一次');
ok(/visibilitychange[\s\S]{0,120}checkFrontendVersion\(\)/.test(admin), '切回前台时补一次自检');
ok(!/location\.reload\(\)[\s\S]{0,80}checkFrontendVersion|checkFrontendVersion\(\)[\s\S]{0,200}location\.reload\(\);[\s\S]{0,40}\}/.test(admin),
  '自检流程内不存在自动整页刷新');

console.log('\n[3] 整页重载唯一出口 + 会话失效停摆');
const reloadCount = (admin.match(/location\.reload\(\)/g) || []).length;
ok(reloadCount === 1, '全站只剩 1 处整页重载调用', reloadCount);
ok(/function reloadNow\(\) \{ location\.reload\(\); \}/.test(admin), '重载统一走 reloadNow() 单一出口');
ok(/function safeReload\(reason\)[\s\S]{0,300}?reloadNow\(\)/.test(admin), 'safeReload 内部调用 reloadNow（保留 60 秒抑制）');
ok(/let __realtimePaused = false;/.test(admin), '存在实时刷新总闸门 __realtimePaused');
ok(/function scheduleSyncRender\(navOpts\) \{\n  if \(__realtimePaused\) return;/.test(admin), 'scheduleSyncRender 受闸门控制');
ok(/function scheduleFlowRefresh\(needPull\) \{\n  if \(__realtimePaused\) return;/.test(admin), 'scheduleFlowRefresh 受闸门控制');
const lo = fnBody(admin, 'showLoginOverlaySafely');
ok(/__realtimePaused = true/.test(lo), '会话失效时闸门关闭实时刷新');
ok(/SyncManager\.disconnectWS\(\)/.test(lo), '会话失效时断开实时同步连接');
ok(/stopTxAutoRefresh\(\)/.test(lo), '会话失效时停掉流水定时刷新');
ok(/function showLoginForm\(\) \{\n  __realtimePaused = true;/.test(admin), '显示登录表单即关闭实时刷新');
ok(/function enterAdmin\(\) \{[\s\S]{0,260}?__realtimePaused = false;/.test(admin), '登录成功才恢复实时刷新');

console.log('\n[4] 全局流水：五个模块的独立筛选集中在置顶筛选栏');
ok(/const TX_BLOCKS = \[[\s\S]{0,400}?key: 'ov'[\s\S]{0,400}?key: 'detail'/.test(admin), 'TX_BLOCKS 覆盖 经营总览/核心资产净额/渠道明细/TOP渠道/流水明细');
ok(/const blockSelectors = TX_BLOCKS\.map/.test(admin), '置顶筛选栏按模块生成选择器');
ok(/class="tx-filter-top" id="txFilterTop"/.test(admin), '存在置顶筛选栏 tx-filter-top');
ok(/id="txFilterTop"[\s\S]{0,2500}?id="finOverviewSlot"/.test(admin), '筛选栏位于页面最顶部（经营总览之前）');
ok(/tx-ft-row tx-ft-mods/.test(admin) && /\$\{blockSelectors\}/.test(admin), '模块选择器渲染进筛选栏第二行');
ok(/function setTxBlockRange\(key, mode\)/.test(admin) && /loadTransactionsView\(\)/.test(fnBody(admin, 'setTxBlockRange')), '选择某模块期间后按该区间重新取数');
ok(/function resetTxBlockRanges\(\)/.test(admin), '提供「全部跟随顶部」一键复位');
ok(/function txRangeOfBlock\(key\)/.test(admin) && /if \(mode === 'follow'\) return \{ from: __txRangeFrom/.test(admin), 'follow = 跟随顶部区间');
ok(/const finKpi = txBlockFin\('kpi'\)/.test(admin) && /const finCh = txBlockFin\('ch'\)/.test(admin) && /const finTop = txBlockFin\('top'\)/.test(admin),
  '核心资产净额 / 渠道明细 / TOP 渠道各用自己的区间数据');
ok(/const fin = txBlockFin\('ov'\)/.test(fnBody(admin, 'loadOverviewStats')), '经营总览用自己区间的 fin');
ok(/txBlockRows\('detail'\)/.test(admin), '流水明细用自己区间的行');
ok(/\.tx-filter-top \{[^}]*position: sticky/.test(css), '筛选栏样式为吸顶（position: sticky）');
ok(/\.tx-blk-pill\.on/.test(css) && /\.tx-pill-sel/.test(css), '模块期间控件有按钮样式与高亮态');
ok(/\.tx-blk-ctl/.test(css), '模块标题处的控件容器有样式');

console.log('\n[5] 登录页可诊断性');
ok(/id="adminLoginVer"/.test(html), '登录页有版本号占位元素');
ok(/adminLoginVer'\)[\s\S]{0,80}BUILD_TEXT|BUILD_TEXT[\s\S]{0,120}adminLoginVer/.test(admin), '登录页显示前端版本号');
ok(/const BUILD_TEXT = FRONT_BUILD \? '前端版本 ' \+ FRONT_BUILD/.test(admin), '版本号文案统一为「前端版本 xxxx」');
const inline = (html.match(/<script>([\s\S]*?)<\/script>/) || [, ''])[1];
ok(/X-API-Key/.test(inline), '登录页内联脚本请求 /api/config 时带上 API Key（否则 401 拿不到俱乐部名称）');

console.log('\n结果: ' + pass + ' 通过, ' + fail + ' 失败');
if (fail) { console.log('失败项:'); fails.forEach(f => console.log('  - ' + f)); process.exit(1); }
