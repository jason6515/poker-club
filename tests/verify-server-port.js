/**
 * 服务端口 + 公告弹窗守卫（静态，无需服务器）
 *
 * 背景：
 *  ① 服务器默认启动端口应为 80（无需带端口号访问），后台「系统设置 → 服务端口」可自定义；
 *     可选 HTTPS（默认 443，需配置证书 / 私钥路径）与 HTTP 同进程并行监听。
 *  ② 「设置 → 邮箱」误触发「通知（公告）」弹窗：根因是公告的异步返回（await /api/config）
 *     在用户已打开弹窗时落地，直接覆盖 / 叠加前台弹窗。两端都必须「有弹窗在前台就让位」。
 *
 * 断言矩阵：
 *   A. 默认端口 80 + 环境变量优先 + 后台 httpPort 兜底
 *   B. 管理接口 GET/POST /api/admin/server-port + 保存即记日志 + 重启提示
 *   C. 可选 HTTPS（enabled + 证书路径校验 + 独立监听失败不影响 HTTP）
 *   D. 公告让位（web modalContainer 占用重试 / 小程序 show* 弹层占用放弃）
 *   E. 榜单胶囊统一「XX 榜」（积分榜不再特殊）
 */
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const read = (p) => { try { return fs.readFileSync(path.join(ROOT, p), 'utf8'); } catch (e) { return ''; } };

let passed = 0, failed = 0;
function ok(name, cond, detail) {
  if (cond) { passed++; console.log('  PASS  ' + name); }
  else { failed++; console.log('  FAIL  ' + name + (detail !== undefined ? '  -> ' + JSON.stringify(detail).slice(0, 300) : '')); }
}

const server = read('server/sync-server.js');
const admin = read('js/admin.js');
const player = read('js/player.js');
const acss = read('css/admin.css');
const mMine = read('wechat-poker/pages/mine/mine.js');
const mEvents = read('wechat-poker/pages/events/events.js');
const mRank = read('wechat-poker/pages/rank/rank.js');
const mHist = read('wechat-poker/pages/history/history.js');

console.log('=== A. 默认端口 80 + 优先级 ===');
ok('环境变量 PORT 优先；未指定时用后台 httpPort，再兜底 80',
  /let BASE_PORT = parseInt\(process\.env\.PORT, 10\) \|\| 0/.test(server)
  && /_cfgPort >= 1 && _cfgPort <= 65535\) \{ BASE_PORT = _cfgPort; PORT = _cfgPort; \}/.test(server)
  && /else \{ BASE_PORT = 80; PORT = 80; \}/.test(server));
ok('不再出现旧的 9090 默认端口', !/parseInt\(process\.env\.PORT, 10\) \|\| 9090/.test(server));
ok('httpPort 配置初始化（缺省 80）', /serverConfig\.httpPort = 80/.test(server));

console.log('=== B. 管理接口与后台面板 ===');
ok("GET/POST /api/admin/server-port 就位", server.includes("pathname === '/api/admin/server-port'")
  && /method === 'POST' && pathname === '\/api\/admin\/server-port'/.test(server));
ok('保存写 serverConfig + 记操作日志（update_server_port）',
  /serverConfig\.httpPort = httpPort;/.test(server) && server.includes("logOperation(me, 'update_server_port'"));
ok('后台已移除「服务端口」面板（端口只在安装向导设定）',
  !admin.includes('loadServerPortPanel') && !admin.includes('saveServerPort')
  && !admin.includes('sp_httpPort') && !admin.includes('服务端口'));

console.log('=== C. 可选 HTTPS（443） ===');
ok('https 配置初始化（enabled/port/certPath/keyPath）',
  /serverConfig\.https = \{ enabled: false, port: 443, certPath: '', keyPath: '' \}/.test(server));
ok('启用 HTTPS 需同时配置证书与私钥路径（400 拒绝）',
  /启用 HTTPS 需同时填写证书与私钥文件路径/.test(server));
ok('HTTPS 与 HTTP 共用请求处理器与 WS 鉴权（requestHandler / wssVerifyClient）',
  /function requestHandler\(req, res\)/.test(server)
  && /function wssVerifyClient\(info, cb\)/.test(server)
  && /httpsMod\.createServer\(opts, requestHandler\)/.test(server)
  && /new WebSocket\.Server\(\{ server: hs, verifyClient: wssVerifyClient \}\)/.test(server));
ok('HTTPS 启动失败只告警，不影响 HTTP 主服务',
  /HTTPS 启动失败（不影响 HTTP 服务）/.test(server) || /HTTPS 启动失败/.test(server));

console.log('=== D. 公告弹窗让位（web + 小程序 4 个 tab） ===');
// 铁律：公告绝不插队 —— 用户一旦开始操作（点开设置/邮箱等弹窗）本次会话直接放弃弹公告，
// 不再「让位后 2s 重试」（旧实现会在用户点「更换邮箱」的瞬间抢到空容器 → 弹公告）。
ok('web：用户已在操作时直接放弃（不再延时重试插队）',
  player.includes('noticeAbandoned') && player.includes('noticeUserActed')
  && player.includes('function anyPlayerModalOpen')
  && /if \(noticeUserActed \|\| anyPlayerModalOpen\(\)\)/.test(player)
  && !/noticeShownThisSession = false; maybeShowNotice/.test(player));
const mpTabs = [['events', mEvents], ['rank', mRank], ['history', mHist]];
for (const [name, src] of mpTabs) {
  ok(`小程序 ${name}：有 show* 弹层打开时不叠加公告`,
    /const busy = Object\.keys\(d\)\.some\(k => k\.indexOf\('show'\) === 0 && d\[k\] === true\)/.test(src), name);
}
// 「我的」页改为永不自动弹（用户就在这页点更换邮箱，任何自动公告都会撞上操作）
ok('小程序 mine：自动公告走统一入口（8 秒窗口内且用户未操作才弹）',
  /_popNotice\(\) \{[\s\S]{0,400}maybeShowNotice/.test(mMine)
  && read('wechat-poker/app.js').includes('launchedAt && Date.now() - launchedAt > 8000'));
ok('小程序：用户打开弹层后全局放弃公告（userActed）',
  read('wechat-poker/utils/ui.js').includes('userActed = true')
  && read('wechat-poker/app.js').includes('if (this.globalData.userActed)'));

console.log('=== E2. 独立榜单「我的页」开关（仅展示开关，不影响排名筛选） ===');
ok('POST /api/admin/restart-listener 就位（仅重启监听：close + tryListen + HTTPS 重挂）',
  server.includes('/api/admin/restart-listener') && server.includes('正在以端口') && /httpsStarted = false/.test(server));
ok('scoreTypesList 序列化携带 showInMine（否则开关状态传不到前端，按钮永远显示「展示」）',
  /showInMine: t\.showInMine !== false/.test(server));
ok('积分类型支持 showInMine（我的页展示开关，默认展示）',
  server.includes('showInMine: body.showInMine === undefined') && server.includes('if (body.showInMine !== undefined)'));
ok('我的页过滤 showInMine=false（web + 小程序）',
  player.includes('t.showInMine !== false') && read('wechat-poker/pages/mine/mine.js').includes('t.showInMine !== false'));
ok('排名页榜单切换不受 showInMine 影响（以服务端 boards 为准，无 showInMine 过滤）',
  !/rankBoardsCache.*showInMine/.test(player) && !/boards.*filter.*showInMine/.test(player));
ok('后台积分类型面板有「我的页 展示/隐藏」按钮',
  admin.includes('toggleScoreTypeMine'));

console.log('=== E. 榜单胶囊统一「XX 榜」 ===');
ok('web 胶囊不再给积分榜豁免「榜」后缀（不再追加「固定」字样）',
  !/b\.id === 'points' \? '' : '<span class="bc-sub">榜<\/span>'/.test(player)
  && /\$\{escapeHtml\(b\.name\)\}榜/.test(player));
ok('小程序胶囊统一加「榜」', !/wx:if="\{\{!item\.builtin\}\}" class="bc-sub"/.test(read('wechat-poker/pages/rank/rank.wxml')));

console.log('=== F. 静默失败防护（安装器 / 启动器 / 内嵌托盘） ===');
const setupUi = read('build/setup/payload/setup-ui.ps1');
const giIdx = setupUi.indexOf('function Get-InstalledPort');
ok('安装向导：Get-InstalledPort 定义在调用之前（否则脚本秒退 = 双击安装包没反应）',
  giIdx > -1 && giIdx < setupUi.indexOf('$DefaultPort = '), { giIdx });
ok('安装向导：全局 trap 兜底（出错弹窗 + 落日志，不再静默退出）',
  /^trap \{/m.test(setupUi) && setupUi.includes('pokerclub-setup-error.log'));
const launcher = read('build/launcher.js');
ok('启动器：GUI 下启动失败可见（错误弹窗 + 诊断日志 + 20s 看门狗）',
  launcher.includes('function __fatalDialog') && launcher.includes('未能在 20 秒内启动')
  && launcher.includes('[FATAL] 未捕获错误'));
ok('内嵌托盘脚本与 build/tray/tray.ps1 逐字节一致（否则 exe 里跑旧托盘：菜单全灰 / 起停点不动）',
  (() => {
    try {
      const a = require(path.join(ROOT, 'build/tray/tray-assets.js'));
      return Buffer.from(a.ps1, 'base64').equals(fs.readFileSync(path.join(ROOT, 'build/tray/tray.ps1')));
    } catch (e) { return false; }
  })());

console.log('=== G. 数据持久化 / 恢复不阻塞 / 优雅停机 ===');
const tray = read('build/tray/tray.ps1');
ok('恢复备份：先应答后台分片落盘（restorePersistAsync + 每文件让出事件循环）',
  server.includes('function restorePersistAsync') && server.includes('restoring: true')
  && /await __yieldLoop\(\)/.test(server) && server.includes('/api/admin/restore-status'));
ok('恢复备份：当前管理员并入管理员表并保留登录态（不会被旧密码锁在门外）',
  /const opName = String\(\(me && me\.username\) \|\| ''\)/.test(server) && server.includes('admins.forEach(a => { if (a !== __op) delete a.token; })'));
ok('数据落盘：原子写 + 覆盖前留 .bak（5 分钟限频）',
  /fs\.renameSync\(tmp, file\)/.test(server) && server.includes('__lastBakAt') && /copyFileSync\(file, file \+ '\.bak'\)/.test(server));
ok('数据加载：损坏改名 .corrupt 留证 + 读 .bak，且绝不用 .bak 覆盖主文件',
  server.includes(".corrupt-") && server.includes('数据文件损坏，已改名留证')
  && server.includes('已从 .bak 载入') && !/copyFileSync\(bak, file\)/.test(server));
ok('每 60 秒自动全量落盘 + exit/SIGINT/SIGTERM 全量落盘',
  /setInterval\(\(\) => \{ try \{ flushAllData\(\)/.test(server) && server.includes("process.on('exit'")
  && /\["SIGINT", "SIGTERM"\]|'SIGINT', 'SIGTERM'/.test(server));
ok('优雅停机接口 /api/internal/stop（stopToken 鉴权 + 仅本机）',
  server.includes("pathname === '/api/internal/stop'") && server.includes('POKER_STOP_TOKEN')
  && /仅允许本机调用/.test(server));
ok('API Key 失效返回 apiKeyInvalid（前端不再误报「无法连接服务器」）',
  server.includes('apiKeyInvalid: true') && admin.includes('无法连接服务器') && /e\.status === 401 \|\| e\.status === 403/.test(admin));
ok('启动器：runtime.json 写入 stopToken 供托盘优雅停机',
  launcher.includes('stopToken: STOP_TOKEN') && launcher.includes('POKER_STOP_TOKEN'));
ok('托盘：停止服务器先调 /api/internal/stop，失败才强杀',
  tray.includes('/api/internal/stop') && tray.includes('x-stop-token'));
ok('后台：恢复进度遮罩 + 轮询 restore-status + 保留登录态',
  admin.includes('showRestoreOverlay') && admin.includes('waitRestoreDone')
  && admin.includes('/api/admin/restore-status'));

console.log('=== H. 大师赛榜计分口径 + 战绩详情兜底 ===');
ok('大师赛分：优先系统「大师分」列 → 兼容「大师积分」自定义列 → 合计 → 场内积分兜底',
  /function masterScoreOf\(h, ctx\)/.test(server) && /\/大师\/\.test\(String\(t\.name/.test(server)
  && server.includes('id: MASTER_SCORE_TYPE_ID'));
ok('大师赛榜：8 列全部只统计大师赛场次（participations/cashes/wins/lifetime 均取 master 口径）',
  /const lifeHistory = isMasterBoard \? fullHistory\.filter\(isMasterRec\)/.test(server)
  && /lifetime: Object\.assign\(statsOf\(lifeHistory\)/.test(server));
ok('战绩详情：无结算快照时用「赛事镜像 + 账号战绩」还原（不再 404）',
  server.includes('synthesized: true') && /if \(!mirror && !rows\.length\)/.test(server)
  && server.includes('tournamentName: hh.tournamentName'));
ok('战绩详情：前端对还原结果给出说明（不误导为数据缺失）',
  admin.includes('data.synthesized') && admin.includes('该场无完整结算快照'));

console.log('=== I. 大师分（大师赛专属）+ 公告只在进入时弹 ===');
const mpMineWxml = read('wechat-poker/pages/mine/mine.wxml');
ok('服务端：内置「大师分」类型（system=master）且不出现在自定义积分类型/独立榜单列表',
  server.includes("const MASTER_SCORE_TYPE_ID = 's_master_points'")
  && server.includes('function ensureMasterScoreType')
  && /\.filter\(t => \(opts && opts\.includeSystem\) \? true : t\.system !== 'master'\)/.test(server));
ok('服务端：大师赛榜优先取「大师分」，非大师赛赛事不发放大师分（结算兜底）',
  /if \(mainId && sc && sc\[mainId\] != null\)/.test(server)
  && /sid === MASTER_SCORE_TYPE_ID && String\(t\.type \|\| ''\) !== 'master'/.test(server));
ok('后台：大师赛类型自动挂「大师分」列，其它类型保存时剔除',
  admin.includes("const MASTER_SCORE_TYPE_ID = 's_master_points'")
  && /isMasterType && !customCols\.some\(c => c\.scoreTypeId === MASTER_SCORE_TYPE_ID\)/.test(admin)
  && /if \(config\.type !== 'master'\) \{[\s\S]{0,160}MASTER_SCORE_TYPE_ID/.test(admin));
ok('选手端 web：我的页「公告」按钮 + 编辑移入设置 + 手动公告弹窗',
  /PlayerApp\.showNoticeModal\(\)/.test(player) && /'编辑资料'/.test(player)
  && /async function showNoticeModal\(\)/.test(player));
ok('小程序：我的页「公告」按钮 + 编辑资料进设置 + 公告只在启动窗口内自动弹',
  mpMineWxml.includes('openNotice') && /data-go="profile"/.test(mpMineWxml)
  && read('wechat-poker/app.js').includes('launchedAt && Date.now() - launchedAt > 8000')
  && read('wechat-poker/pages/mine/mine.js').includes('openNotice()'));

console.log('=== J. 战绩详情（无 id 也能开）+ 小程序公告 ===');
ok('战绩详情：支持「赛事名 + 日期」反查（旧记录没有 tournamentId 也能打开）',
  (server.includes("url.searchParams.get('name')") && server.includes("url.searchParams.get('date')"))
  && /if \(!cleanId && !nm\)/.test(admin));
ok('战绩详情：前端把 名称/日期 一起传给接口',
  /showAdminHistoryDetail\('\$\{escapeAttr\(rec\.tournamentId \|\| ''\)\}/.test(admin));
ok('小程序：公告统一走共用弹层（进入自动弹与「公告」按钮同一入口，不用独立页）',
  read('wechat-poker/utils/notice-popup.js').includes('function show(page, opts)')
  && read('wechat-poker/pages/mine/mine.js').includes("require('../../utils/notice-popup.js')")
  && read('wechat-poker/app.js').includes('cur.showNoticePopup')
  && read('wechat-poker/pages/mine/mine.wxml').includes('<include src="/pages/notice/notice-popup.wxml" />')
  && ['events', 'history', 'rank'].every(p =>
    read('wechat-poker/pages/' + p + '/' + p + '.wxml').includes('<include src="/pages/notice/notice-popup.wxml" />')
    && read('wechat-poker/pages/' + p + '/' + p + '.js').includes("require('../../utils/notice-popup.js')")));
ok('小程序：四个 tab 页都实现了共用弹层事件（少一个就「点了没反应」）',
  ['events', 'history', 'rank', 'mine'].every(p => {
    const src = read('wechat-poker/pages/' + p + '/' + p + '.js');
    return ['openNotice(', 'closeNotice(', 'previewNoticeImage(', 'openNoticeFile('].every(fn => src.includes(fn));
  }));
ok('小程序：公告弹层样式被各 tab 页 @import（否则只在小程序「我的」页有样式）',
  ['events', 'history', 'rank', 'mine'].every(p =>
    read('wechat-poker/pages/' + p + '/' + p + '.wxss').includes('@import "/pages/notice/notice-popup.wxss";')));
ok('小程序公告页（兜底）：拉取公告 + 无公告时显示提示',
  read('wechat-poker/pages/notice/notice.js').includes('/api/config')
  && read('wechat-poker/pages/notice/notice.wxml').includes('当前没有公告'));
ok('小程序：兜底公告页仍注册在 app.json（当前页没有弹层时才 navigateTo 它）',
  read('wechat-poker/app.json').includes('pages/notice/notice')
  && read('wechat-poker/app.js').includes("url: '/pages/notice/notice'"));
ok('后台榜单芯片不显示「固定」字样（与用户端一致），且榜单清单含内置大师赛榜',
  !/rbc-ico[^\n]*固定/.test(admin) && server.includes('{ id: MASTER_BOARD_ID, name: MASTER_BOARD_NAME'));

console.log('=== K. 大师榜唯一性 / 小程序公告弹窗 ===');
ok('小程序公告页（兜底）：正文 + 图片大图 + 附件预览（与 web 一致）',
  read('wechat-poker/pages/notice/notice.wxml').includes('bindtap="openFile"')
  && read('wechat-poker/pages/notice/notice.js').includes('wx.downloadFile')
  && read('wechat-poker/pages/notice/notice.js').includes('openDocument')
  && read('wechat-poker/pages/notice/notice.js').includes('wx.previewImage'));
ok('后台榜单清单接口（board-seasons）也带内置大师赛榜',
  /pathname === '\/api\/admin\/board-seasons'\)[\s\S]{0,900}\{ id: MASTER_BOARD_ID/.test(server));
ok('与「大师赛榜」重名的自定义类型不再单独成榜（boardScoreTypes 过滤）',
  server.includes('function isMasterLikeScoreName') && server.includes('function boardScoreTypes')
  && /boardScoreTypes\(\)\.map/.test(server)
  && /scoreTypes: scoreTypesList\(\)\.filter\(t => !isMasterLikeScoreName\(t\.name\)\)/.test(server));
ok('管理端标注「已并入大师赛榜」',
  server.includes('mergedIntoMaster: isMasterLikeScoreName(t.name)') && admin.includes('已并入大师赛榜'));
ok('小程序公告页已注册进 app.json（否则 navigateTo 会失败）',
  read('wechat-poker/app.json').includes('"pages/notice/notice"'));
ok('web 与小程序一致：页头「公告 + 设置」且设置内不再重复放公告',
  /mha-txt">公告/.test(player) && /openNotice/.test(mpMineWxml)
  && !mpMineWxml.includes('data-go="notice"')
  && !/set-list[\s\S]{0,300}'公告'/.test(player));

console.log('=== L. 重装不丢数据 / 删除积分类型 / 旧版本接管 ===');
ok('loadJSON：文件被占用（EBUSY/EPERM）时只重试与读 .bak，**绝不**用 .bak 覆盖主文件',
  server.includes('Atomics.wait') && server.includes("ioErr") && !/copyFileSync\(bak, file\)/.test(server));
ok('安装器：先请求优雅停机（落盘）再强杀，并覆盖 PokerClub-debug',
  read('build/setup/payload/setup-ui.ps1').includes('/api/internal/stop')
  && read('build/setup/payload/setup-ui.ps1').includes("'PokerClub-debug'"));
ok('旧版本占位时新进程接管端口（比较 X-Poker-Build）',
  server.includes('function probeRemoteBuild') && server.includes('检测到旧版本仍在端口'));
ok('自定义积分类型支持删除（409 二次确认 + 系统类型禁止删）',
  server.includes('body.remove === true') && server.includes('needForce: true')
  && admin.includes('function deleteScoreType') && admin.includes("deleteScoreType('"));
console.log(`\n===== 服务端口 + 公告让位：${passed} 通过 / ${failed} 失败 =====`);
process.exit(failed ? 1 : 0);
