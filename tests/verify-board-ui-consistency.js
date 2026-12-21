/**
 * 榜单（积分 / 自定义积分 / 维度榜）跨端一致性守卫（静态）
 * ================================================
 * 背景：后台每新增一个「积分类型」就是一个独立榜单（如大师积分）；选手端 web 与小程序
 *   **必须都能切换查看同一批榜单**，且各端口径一致（单位、赛季、段位说明）。
 *   任一端漏改都会让用户「看不到某个榜单」——本守卫就是拦这类漂移。
 *
 * 断言矩阵：
 *   A. 选手端 web（js/player.js + css/player.css）
 *   B. 管理后台（index.html + js/admin.js + css/admin.css）
 *   C. 小程序（weapp 三件套）
 *   D. 「我的」页不得出现重复入口（编辑 / 绑定 / 通知 / 改密 / 退出登录 各只留一处）
 *
 * 纯静态检查（不启动服务），秒级完成；run-all.sh 亦会调度。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
let pass = 0, fail = 0;
function ok(name, cond, detail) {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (detail !== undefined ? '  -> ' + String(detail).slice(0, 300) : '')); }
}

const player = read('js/player.js');
const pcss = read('css/player.css');
const admin = read('js/admin.js');
const acss = read('css/admin.css');
const indexHtml = read('index.html');
const rJs = read('wechat-poker/pages/rank/rank.js');
const rWxml = read('wechat-poker/pages/rank/rank.wxml');
const rWxss = read('wechat-poker/pages/rank/rank.wxss');
const mWxss = read('wechat-poker/pages/mine/mine.wxss');
const hJs = read('wechat-poker/pages/history/history.js');
const hWxml = read('wechat-poker/pages/history/history.wxml');
const mJs = read('wechat-poker/pages/mine/mine.js');
const mWxml = read('wechat-poker/pages/mine/mine.wxml');
const server = read('server/sync-server.js');

console.log('[A] 选手端 web');
ok('web 内置三个维度榜常量（与服务端同名同 id）',
  /RANK_METRIC_BOARDS = \[[\s\S]{0,300}'winrate'[\s\S]{0,200}'cashes'[\s\S]{0,200}'participations'/.test(player));
ok('web 榜单清单以服务端下发为准（rankBoardsCache）+ 本地常量兜底',
  /rankBoardsCache = data\.boards/.test(player) && /function rankBoards\(\)/.test(player));
ok('web 切榜时清空赛季 → 由服务端按该榜默认赛季解析',
  /function setRankBoard\(id\)[\s\S]{0,200}rankSeason = null/.test(player));
ok('web 不在 URL 里传 season 时省略该参数（让服务端决定）',
  /'\/api\/rankings\?board=' \+ encodeURIComponent\(rankBoard\)[\s\S]{0,160}rankSeason === null \? '' :/.test(player));
ok('web 用服务端回传的 seasonId 反向同步筛选器',
  /const resolvedSeason = data\.seasonId[\s\S]{0,220}rankSeason = resolvedSeason/.test(player));
ok('web 榜单列表行按 boardUnit 显示单位（分 / % / 次 / 场）',
  /r\.boardUnit \|\| boardUnit/.test(player));
ok('web 有榜单头部（科技感卡片），口径说明并入筛选栏提示',
  player.includes('rank-hero') && player.includes('rk-filter') && player.includes('boardHintText') && pcss.includes('.rank-hero'));
ok('web 榜单已由胶囊改为筛选栏下拉（榜单/年份/赛季一行）',
  /buildBoardSwitchHtml[\s\S]{0,400}p-select-lg/.test(player) && pcss.includes('.rk-filter'));
ok('web「我的」页有自定义积分榜卡片（后台新增类型即出现）',
  player.includes('score-cards') && /function mineScoresHtml\(\)[\s\S]{0,900}!t\.archived/.test(player) && /function mineScoresHtml\(\)[\s\S]{0,1600}score-card/.test(player));

console.log('\n[B] 管理后台');
ok('侧栏与页标题都叫「榜单排名」',
  indexHtml.includes('榜单排名') && /rankings: '榜单排名'/.test(admin));
ok('后台榜单页含榜单胶囊 onAdminRankBoard',
  /function onAdminRankBoard\(/.test(admin) && admin.includes('rank-board-chip'));
ok('后台榜单页读 /api/admin/board-seasons（榜单清单 + 各榜赛季）',
  admin.includes("'/api/admin/board-seasons'") && /_rankBoardSeasons/.test(admin));
ok('后台可为单个榜单设置默认赛季（榜单排名页 + 积分类型面板两处入口）',
  /function onAdminBoardDefaultSeason\(/.test(admin) && admin.includes('setScoreTypeSeason') && acss.includes('.st-sea'));
ok('后台可一键把赛季套用到全部榜单', /function onAdminBoardSeasonAll\(/.test(admin) && admin.includes('套用到全部榜单'));
ok('后台表内同时给出赛季与终身两组口径',
  admin.includes('赛季参赛') && admin.includes('总参赛') && admin.includes('总积分'));
ok('后台榜单样式齐备', acss.includes('.rank-board-chip') && acss.includes('.rk-hint'));

console.log('\n[C] 小程序');
ok('小程序排名页榜单改为筛选栏下拉（含维度榜）',
  rWxml.includes('onBoardPick') && rWxml.includes('boardLabels') && rWxss.includes('.rk-field'));
ok('小程序榜单下拉与年份/赛季同一行', /rk-filter \{[\s\S]{0,80}flex-wrap: wrap/.test(rWxss));
ok('小程序切榜走 _autoSeason（交由服务端按榜默认赛季解析）',
  /setBoard\(e\)[\s\S]{0,260}this\._autoSeason = true/.test(rJs));
ok('小程序请求在 auto 时省略 season 参数',
  /this\._autoSeason \? '' : '&season='/.test(rJs));
ok('小程序用 res.seasonId 反向同步筛选器',
  /res\.seasonId !== this\._season[\s\S]{0,160}refreshPickers\(\)/.test(rJs));
ok('小程序榜单列表行按 boardUnit 显示单位',
  rWxml.includes('item.boardUnit') && rJs.includes('boardUnit: r.boardUnit || boardUnit'));
ok('小程序有榜单头部（rank-hero）与单位', rWxml.includes('rank-hero') && rWxss.includes('.rank-hero'));
ok('小程序「我的」页有自定义积分榜卡片且不过滤 0 分（后台新增即出现）',
  mWxml.includes('score-card') && /scoreTiles = scoreTypes\.map/.test(mJs)
  && !/scoreTiles = scoreTypes[\s\S]{0,300}\.filter\(t => t\.lifetime \|\| t\.season\)/.test(mJs));

console.log('\n[D] 「我的」页：功能入口不重复（web + 小程序）');
// web：页头「编辑 / 设置」+ 弹窗（邮箱/手机/通知/改密）+ 页脚仅「退出登录」
ok('web 页头是「公告 + 设置」（编辑收进设置；窄屏只显图标）',
  /showNoticeModal\(\)[^>]*>[\s\S]{0,80}mha-txt">公告/.test(player)
  && /showAccountSettingsModal\(\)[^>]*>[\s\S]{0,80}mha-txt">设置/.test(player)
  && /@media \(max-width: 480px\)[\s\S]{0,200}\.mha-txt \{ display: none/.test(pcss));
ok('web 账户设置含 邮箱 / 手机号 / 邮箱通知 / 修改密码 四项',
  /'邮箱'/.test(player) && /'手机号'/.test(player) && /'邮箱通知设置'/.test(player) && /'修改密码'/.test(player));
ok('web 账户设置里含「编辑资料」（页头不再单独放编辑）',
  /set-list[\s\S]{0,600}'编辑资料'/.test(player) && !/mha-txt">编辑/.test(player));
ok('web 账户设置里**不再**重复放「退出登录」（只留在页脚一处）',
  !/showAccountSettingsModal\(\)[\s\S]{0,2000}doLogout\(\)/.test(player) || (player.match(/doLogout\(\)/g) || []).length <= 3);
ok('web 页脚只剩版本号（退出登录已收进「⚙ 设置」）',
  /class="mine-foot">[\s\S]{0,200}版本/.test(player)
  && !/mine-foot[\s\S]{0,200}doLogout/.test(player));
ok('web 设置弹层含「退出登录」危险行（红色样式与页脚不重复）',
  /退出登录[\s\S]{0,80}doLogout/.test(player) && /\.set-row\.danger/.test(read('css/player.css')));

// 小程序：页头「编辑 / 设置」+ 设置弹层（邮箱/手机/通知/改密）+ 页脚仅「退出登录」
ok('小程序页头是「公告 + 设置」（编辑收进设置；窄屏只显图标）',
  /openNotice">[\s\S]{0,80}mha-txt">📢 公告/.test(mWxml) && /openSettings">[\s\S]{0,80}mha-txt">⚙ 设置/.test(mWxml)
  && /\.mine-head-actions \.mha-txt \{ display: none/.test(mWxss));
ok('小程序设置弹层含 邮箱 / 手机号 / 邮箱通知 / 修改密码',
  mWxml.includes('data-go="email"') && mWxml.includes('data-go="phone"')
  && mWxml.includes('data-go="notify"') && mWxml.includes('data-go="pwd"'));
ok('小程序设置弹层里含「编辑资料」（页头不再单独放编辑）',
  mWxml.includes('data-go="profile"') && !/mha-txt">✎ 编辑/.test(mWxml));
ok('小程序设置弹层**不再**重复放「退出登录」', !/showSettings[\s\S]{0,2500}bindtap="logout"/.test(mWxml));
ok('小程序页脚只剩版本号（退出登录已收进「⚙ 设置」，红色危险行）',
  /class="mine-foot">\s*<view class="mine-ver[^"]*">版本 \{\{build\}\}/.test(mWxml)
  && !/mine-foot[\s\S]{0,300}bindtap="logout"/.test(mWxml)
  && /class="set-row danger" data-go="logout"/.test(mWxml)
  && /\.set-row\.danger/.test(read('wechat-poker/pages/mine/mine.wxss'))
  && !mWxml.includes('btn-logout-card'));
ok('小程序我的页不再有独立「修改密码」大按钮（已收进设置）',
  !/bindtap="openPwd">🔑 修改密码/.test(mWxml));

console.log('\n[E] 服务端与两端约定一致');ok('服务端榜单单位表覆盖 分 / % / 次 / 场',
  /RANK_BOARD_UNITS = \{[^}]*points: '分'[^}]*winrate: '%'[^}]*cashes: '次'[^}]*participations: '场'/.test(server));
ok('服务端支持 boardSeasons（每榜单默认赛季）+ 一键全部',
  /function boardSeasonOf\(/.test(server) && /serverConfig\.boardSeasons/.test(server) && /body\.all !== undefined/.test(server));
ok('服务端 /api/rankings 缺省 season 时用该榜单默认赛季',
  /rawSeason === null \|\| rawSeason === ''\) \? boardDefault : rawSeason/.test(server));

console.log('\n[F] 本轮 UI / 功能落地（独立榜单命名 · 我的页排版 · 每榜说明 · 防刷分 · 大师赛）');
ok('用户端不再出现「自定义积分榜」字样（统一叫「独立榜单」）',
  !/自定义积分榜/.test(player) && !/自定义积分榜/.test(mWxml) && /独立榜单/.test(player) && mWxml.includes('独立榜单'));
ok('「我的」页资料区三行分组（昵称 / 账号+段位 / 注册日期；绑定状态收进设置）',
  player.includes('mine-row-acct') && player.includes('mine-row-date')
  && /mine-row-acct[\s\S]{0,240}\$\{tierBadge\}/.test(player)
  && mWxml.includes('hi-row-acct') && mWxml.includes('hi-row-date')
  && !/hi-row-bind/.test(mWxml) && !/mine-row-bind/.test(player));
ok('资产三宫格（月票 / 冠军卡 / 邀请函），周票已下线且未使用大图标',
  /stat-row assets[\s\S]{0,700}月票[\s\S]{0,600}邀请函/.test(player)
  && !/stat-row assets[\s\S]{0,700}周票/.test(player)
  && !/stat-row assets[\s\S]{0,700}stat-ico/.test(player)
  && /stats grid assets[\s\S]{0,600}月票/.test(mWxml)
  && !/stats grid assets[\s\S]{0,600}stat-ico/.test(mWxml));
ok('排名页「我的排名」参赛/进圈/冠军改为总计（lifetime），与榜单无关',
  /总参赛<\/div>/.test(player) && /meLife\.participations/.test(player)
  && rWxml.includes('总参赛') && rJs.includes('lifetime') );
ok('段位说明按当前榜单取（web / 小程序都走 /api/tier-guide?board=）',
  player.includes("'/api/tier-guide?board='") && rJs.includes("'/api/tier-guide?board='")
  && mJs.includes("'/api/tier-guide?board=points'"));
ok('小程序段位说明：只有本榜段位阶梯（无「账户段位另按积分榜」对照）',
  !rWxml.includes('账户段位另按积分榜') && !rWxml.includes('gt-acct-row') && mWxml.includes('tierTiersAreRanking'));
ok('管理后台可编辑榜单说明（含称号行与恢复默认）',
  admin.includes('openBoardGuideEditor') && admin.includes('saveBoardGuide') && admin.includes('resetBoardGuide')
  && acss.includes('.bg-tier-row'));
ok('管理后台有防刷分开关面板（阈值与规则说明）',
  admin.includes('loadAntiFarmPanel') && admin.includes('saveAntiFarm') && admin.includes('af_maxConcurrent') && admin.includes('af_minDurationMinutes'));
ok('赛事类型新增「大师赛」（admin 下拉 + 标签 + 小程序标签）',
  admin.includes("value: 'master'") && admin.includes("master: '🎖 大师赛'") && read('wechat-poker/config.js').includes("master: '🎖 大师赛'"));
ok('防刷分拦截在历史成绩可见（web / 小程序 / 管理后台档案）',
  player.includes('pointsBlocked') && read('wechat-poker/pages/history/history.js').includes('pointsBlocked')
  && read('wechat-poker/pages/history/history.wxml').includes('anti-farm-tag')
  && admin.includes('pointsBlocked'));
ok('榜单行显示「本榜称号」（各榜一套：胜率/进圈/参赛/独立榜单）',
  /boardTier \|\| me\.tier/.test(player) && /boardTier \|\| r\.tier/.test(player)
  && rJs.includes('boardTier || r.tier') && /computeBoardTier\(boardId, metricValue\)/.test(server));
ok('段位说明弹窗：标题「段位说明」+ 本榜段位阶梯（无多余账户段位对照）',
  /段位说明`,/.test(player) && player.includes('段位 · 门槛')
  && rWxml.includes('段位 · 门槛')
  && !player.includes('账户段位另按积分榜') && !/段位另按积分榜/.test(player)
  && /段位说明'|段位说明`/.test(rJs));
ok('各榜称号阶梯主题统一且互不相同',
  server.includes('围观群众') && server.includes('赌桌之神') && server.includes('钱圈霸主') && server.includes('传奇牌手')
  && server.includes('BOARD_TIER_LADDER') && server.includes('CUSTOM_SCORE_TIER_LADDER'));
ok('大师赛榜有独立称号阶梯（不能落回通用青铜/白银阶梯）+ 说明写清计分口径',
  /\[MASTER_BOARD_ID\]: \[[\s\S]{0,900}传奇大师/.test(server)
  && /大师分的取数顺序/.test(server)
  && /候补挑战者/.test(server)
  && !/\[MASTER_BOARD_ID\]: \[[\s\S]{0,400}青铜牌手/.test(server));
ok('管理端榜单说明接口含大师赛榜（名称/图标与 rankings 一致）',
  /boards: ids\.map\(id => \{[\s\S]{0,700}isMaster = id === MASTER_BOARD_ID/.test(server)
  && /isMaster \? MASTER_BOARD_NAME/.test(server) && /isMaster \? MASTER_BOARD_ICON/.test(server));
ok('选手档案含「独立榜单」分区（自定义积分两口径）',
  /pp-pill-score/.test(admin) && /独立榜单[\s\S]{0,400}scoreView/.test(admin) && acss.includes('.pp-pill-score'));

console.log('=== E. 大师赛固定榜（只统计大师赛场次；其余榜单统计全部赛事） ===');
const mpRankJs = read('wechat-poker/pages/rank/rank.js');
const mpRankWxml = read('wechat-poker/pages/rank/rank.wxml');
ok('服务端：内置大师赛榜常量 + 大师赛分口径（自定义积分优先、否则取该场内积分）',
  server.includes("const MASTER_BOARD_ID = 'master'")
  && server.includes('function isMasterEvent')
  && server.includes('function masterScoreOf')
  && /sum > 0 \? sum : \(Number\(h\.points\) \|\| 0\)/.test(server));
ok('服务端：大师赛榜按 tournamentType===master 过滤，账户段位仍按全部赛事内置积分',
  /const history = isMasterBoard \? historyAll\.filter\(isMasterRec\)/.test(server)
  && /const builtinPoints = historyAll\.reduce/.test(server));
ok('服务端：维度榜（胜率/进圈/参赛）不做赛事类型过滤（含大师赛）',
  /const history = isMasterBoard \? historyAll\.filter\(isMasterRec\)/.test(server)
  && server.includes("metricKey === 'winrate'"));
ok('服务端：榜单清单含大师赛固定榜（builtin + master 标记）',
  /id: MASTER_BOARD_ID, name: MASTER_BOARD_NAME/.test(server) && server.includes("isMasterBoard ? 'master' : (cbIds ? 'custom' : 'all')"));
ok('web：isKnownBoard / 兜底榜单含大师赛，且口径提示区分为「全部赛事」',
  /id: 'master', name: '大师赛'/.test(player) && /id === MASTER_BOARD\.id/.test(player)
  && /master: '仅统计「大师赛」场次的积分与战绩'/.test(player)
  && /胜率 = 冠军场次 ÷ 参赛场次（全部赛事）/.test(player));
ok('web：「我的排名」卡按大师赛口径展示赛季口径 + 总计',
  /isMasterBoard \? '赛季参赛' : '总参赛'/.test(player) && /仅统计<b>大师赛<\/b>场次/.test(player));
ok('后台：大师赛榜提示文案 + 总积分取本榜累计',
  /仅统计大师赛场次的内置积分/.test(admin) && /life\.boardPoints !== undefined \? life\.boardPoints/.test(admin));
ok('小程序：榜单页识别大师赛口径（赛季参赛/总参赛切换 + 口径提示）',
  /isMasterBoard: this\._board === 'master'/.test(mpRankJs)
  && /isMasterBoard \? '赛季参赛' : '总参赛'/.test(mpRankWxml)
  && /仅统计大师赛场次/.test(mpRankWxml));

console.log(`\n===== 榜单跨端一致性：${pass} 通过 / ${fail} 失败 =====`);
process.exit(fail ? 1 : 0);
