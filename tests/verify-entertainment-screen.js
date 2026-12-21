/**
 * 娱乐赛类型 + 大屏独立 URL 验证
 *
 * 验证项：
 *  1. admin.js 创建比赛表单包含娱乐赛选项（鱿鱼游戏 / 蘑菇游戏）
 *  2. screen.js 支持读取 ?id= 参数
 *  3. 运行时：创建娱乐赛后，screen.html?id=<id> 可访问且含对应赛事类型标识
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const os = require('os');

const ROOT = path.join(__dirname, '..');
const PORT = parseInt(process.argv[2], 10) || 9299;

let pass = 0, fail = 0;
function ok(cond, name, detail) {
  if (cond) { pass++; console.log('  \u2713 ' + name); }
  else { fail++; console.log('  \u2717 ' + name + (detail ? '\n      ' + detail : '')); }
}

function post(p, body) {
  return new Promise(resolve => {
    const data = JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port: PORT, path: p, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => resolve({ code: res.statusCode, body: d }));
    });
    req.on('error', e => resolve({ code: 'ERR', body: e.message }));
    req.setTimeout(8000, () => { req.destroy(); resolve({ code: 'TIMEOUT', body: '' }); });
    req.write(data);
    req.end();
  });
}

function get(p) {
  return new Promise(resolve => {
    const req = http.get({ host: '127.0.0.1', port: PORT, path: p }, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => resolve({ code: res.statusCode, body: d }));
    });
    req.on('error', e => resolve({ code: 'ERR', body: e.message }));
    req.setTimeout(8000, () => { req.destroy(); resolve({ code: 'TIMEOUT', body: '' }); });
  });
}

async function waitPort(retries = 40, delay = 500) {
  for (let i = 0; i < retries; i++) {
    const r = await get('/api/admin/status');
    if (r.code === 200) return true;
    await new Promise(r2 => setTimeout(r2, delay));
  }
  return false;
}

(async () => {
  console.log('=== 娱乐赛 + 大屏独立 URL 验证 ===');

  const adminJs = fs.readFileSync(path.join(ROOT, 'js', 'admin.js'), 'utf8');
  const screenJs = fs.readFileSync(path.join(ROOT, 'js', 'screen.js'), 'utf8');
  const playerJs = fs.readFileSync(path.join(ROOT, 'js', 'player.js'), 'utf8');
  const screenHtml = fs.readFileSync(path.join(ROOT, 'screen.html'), 'utf8');
  const adminCss = fs.readFileSync(path.join(ROOT, 'css', 'admin.css'), 'utf8');
  const playerCss = fs.readFileSync(path.join(ROOT, 'css', 'player.css'), 'utf8');
  const screenCss = fs.readFileSync(path.join(ROOT, 'css', 'screen.css'), 'utf8');

  // 1) 静态检查：admin.js
  ok(/entertainment_squid/.test(adminJs), 'admin.js 包含「娱乐赛 · 鱿鱼游戏」类型');
  ok(/entertainment_mushroom/.test(adminJs), 'admin.js 包含「娱乐赛 · 蘑菇游戏」类型');
  ok(/screen\.html\?id=\$\{t\.id\}/.test(adminJs), '赛事总览卡片含「打开大屏」按钮链接');
  ok(/window\.open\('screen\.html\?id=\$\{t\.id\}'/.test(adminJs), '当前比赛页「打开大屏」携带比赛 id');
  ok(/openScreenFullscreen\('\$\{t\.id\}'\)/.test(adminJs), '当前比赛页「投屏模式」携带比赛 id');
  ok(/ADMIN_TOURNAMENT_TYPE_LABELS/.test(adminJs), 'admin.js 赛事类型标签映射');
  ok(/tc-type-badge/.test(adminJs) && /tc-type-badge/.test(adminCss), '管理端赛事卡片显示赛事类型徽章');
  ok(/function startTournamentFromCard/.test(adminJs), 'admin.js 提供 startTournamentFromCard 函数');
  ok(/&#9654; 开始比赛/.test(adminJs), '赛事总览卡片含「开始比赛」按钮');
  ok(/pauseCurrentTournament\('\$\{t\.id\}'\)/.test(adminJs), '赛事总览卡片含「暂停」按钮');
  ok(/resumeCurrentTournament\('\$\{t\.id\}'\)/.test(adminJs), '赛事总览卡片含「继续」按钮');
  ok(/nextLevelCurrent\('\$\{t\.id\}'\)/.test(adminJs), '赛事总览卡片含「下一级」按钮');
  ok(/fastForwardCurrent\(60, '\$\{t\.id\}'\)/.test(adminJs), '赛事总览卡片含「快进」按钮');
  ok(/finishCurrentTournament\('\$\{t\.id\}'\)/.test(adminJs), '赛事总览卡片含「结束比赛」按钮');
  ok(/ENTERTAINMENT_STRUCTURES/.test(adminJs), 'admin.js 引用 ENTERTAINMENT_STRUCTURES');

  // 2) 静态检查：screen.js / screen.html
  ok(/function getScreenUrlId/.test(screenJs), 'screen.js 提供 getScreenUrlId 函数');
  ok(/new URLSearchParams\(location\.search\)\.get\('id'\)/.test(screenJs), 'screen.js 读取 ?id= 参数');
  ok(/urlPinnedId/.test(screenJs), 'screen.js 锁定 URL 固定比赛，避免被同步切走');
  ok(/TOURNAMENT_TYPE_LABELS/.test(screenJs), 'screen.js 包含赛事类型标签映射');
  ok(/entertainment_squid/.test(screenJs), 'screen.js 识别 entertainment_squid 类型');
  ok(/entertainment_mushroom/.test(screenJs), 'screen.js 识别 entertainment_mushroom 类型');
  ok(/eyebrowEl\.classList\.toggle\('entertainment'/.test(screenJs), '大屏娱乐赛 eyebrow 切换特殊样式');
  ok(/club-eyebrow\.entertainment/.test(screenCss), '大屏娱乐赛 eyebrow 紫色发光样式');
  ok(/id="screenEyebrow"/.test(screenHtml), '大屏 HTML 的 eyebrow 可动态更新');
  ok(/function getScreenTargetId/.test(screenJs), 'screen.js 提供 getScreenTargetId 解析目标比赛');
  ok(/getScreenTargetId\(\)/.test(screenJs), 'renderScreen / renderScreenData 使用 getScreenTargetId');
  ok(/backBtn.*classList\.toggle\('hidden', !browsingHistoryId \|\| !!urlPinnedId\)/.test(screenJs), 'URL 固定大屏不显示「返回赛事总览」');

  // 2.5) 静态检查：选手端
  ok(/EVENT_TYPE_LABELS/.test(playerJs), 'player.js 赛事类型标签映射');
  ok(/t-type-badge/.test(playerJs) && /t-type-badge/.test(playerCss), '选手端赛事卡片/历史显示类型徽章');
  ok(/applyClubName/.test(playerJs), 'player.js 应用俱乐部名称到页面');
  ok(/loadClubName/.test(playerJs), 'player.js 初始化拉取俱乐部名称');
  ok(/showModalHtmlTitle/.test(playerJs), 'player.js 提供支持 HTML title 的弹窗');
  ok(/showModalHtmlTitle\(`.+t-type-badge/.test(playerJs), '选手端赛事详情弹窗 title 使用 HTML 徽章');
  ok(/Store\.getSettings\(\)\.clubName/.test(screenJs), '大屏俱乐部名称优先使用 settings');
  ok(/function getScreenUrlId/.test(screenJs), 'screen.js 提供 getScreenUrlId 函数');
  ok(/new URLSearchParams\(location\.search\)\.get\('id'\)/.test(screenJs), 'screen.js 读取 ?id= 参数');
  ok(/urlPinnedId/.test(screenJs), 'screen.js 锁定 URL 固定比赛，避免被同步切走');
  ok(/TOURNAMENT_TYPE_LABELS/.test(screenJs), 'screen.js 包含赛事类型标签映射');
  ok(/entertainment_squid/.test(screenJs), 'screen.js 识别 entertainment_squid 类型');
  ok(/entertainment_mushroom/.test(screenJs), 'screen.js 识别 entertainment_mushroom 类型');
  ok(/id="screenEyebrow"/.test(screenHtml), '大屏 HTML 的 eyebrow 可动态更新');

  // 2.6) 跨端赛事类型标签一致性（三端必须完全相同，避免同一赛事类型显示不同名称）
  function extractLabelMap(src, varName) {
    const start = src.indexOf('const ' + varName + ' = {');
    if (start < 0) return null;
    const open = src.indexOf('{', start);
    let depth = 0, end = -1;
    for (let i = open; i < src.length; i++) {
      if (src[i] === '{') depth++;
      else if (src[i] === '}') { depth--; if (depth === 0) { end = i; break; } }
    }
    if (end < 0) return null;
    const body = src.slice(open + 1, end);
    const map = {};
    const re = /([A-Za-z_][\w]*)\s*:\s*(['"])((?:\\.|[^'\\])*)\2/g;
    let m;
    while ((m = re.exec(body)) !== null) map[m[1]] = m[3];
    return map;
  }
  const adminLabels = extractLabelMap(adminJs, 'ADMIN_TOURNAMENT_TYPE_LABELS');
  const screenLabels = extractLabelMap(screenJs, 'TOURNAMENT_TYPE_LABELS');
  const playerLabels = extractLabelMap(playerJs, 'EVENT_TYPE_LABELS');
  if (adminLabels && screenLabels && playerLabels) {
    const keys = Object.keys(adminLabels);
    let consistent = true;
    const mism = [];
    for (const k of keys) {
      if (screenLabels[k] !== adminLabels[k] || playerLabels[k] !== adminLabels[k]) {
        consistent = false;
        mism.push(`${k}: admin=${adminLabels[k]} / screen=${screenLabels[k]} / player=${playerLabels[k]}`);
      }
    }
    // 反向检查 screen/player 是否有 admin 不存在的键
    for (const k of Object.keys(screenLabels)) if (!(k in adminLabels)) { consistent = false; mism.push(`screen 多余键 ${k}=${screenLabels[k]}`); }
    for (const k of Object.keys(playerLabels)) if (!(k in adminLabels)) { consistent = false; mism.push(`player 多余键 ${k}=${playerLabels[k]}`); }
    ok(consistent, '三端赛事类型标签完全一致（admin/screen/player 同一类型显示相同名称）', mism.join(' ; '));
  } else {
    ok(false, '三端赛事类型标签映射均可解析', 'admin/screen/player 标签映射解析失败');
  }

  // 2.7) 跨端比赛状态标签一致性（paused 必须为「已暂停」、pending 必须为「待开始」，三端统一）
  ok(!/paused:\s*'暂停'/.test(screenJs), '大屏 paused 状态显示为「已暂停」（非「暂停」）');
  ok(!/paused:\s*'暂停'/.test(playerJs), '选手端 paused 状态显示为「已暂停」（非「暂停」）');
  ok(!/pending:\s*\['未开始'/.test(playerJs), '选手端 pending 状态显示为「待开始」（非「未开始」）');
  ok(!/pending:\s*'未开始'/.test(playerJs), '选手端 pending 状态显示为「待开始」（非「未开始」）');
  ok(/paused:\s*'已暂停'/.test(adminJs) && /paused:\s*'已暂停'/.test(screenJs) && /paused:\s*'已暂停'/.test(playerJs), '三端 paused 状态均为「已暂停」');
  ok(/pending:\s*'待开始'/.test(adminJs) && /pending:\s*'待开始'/.test(screenJs) && /pending:\s*'待开始'/.test(playerJs), '三端 pending 状态均为「待开始」');

  // 2.8) 跨端当前盲注级别计算同源（选手端须调用共享 computeCurrentBlinds / Store.getCurrentBlinds，不得自行索引）
  ok(!/currentLevel\s*\|\|\s*0\)\s*-\s*1/.test(playerJs), '选手端当前级别索引不再对 currentLevel 减 1（须与 store/screen 的 0-based 一致）');
  ok(/const blinds = computeCurrentBlinds\(t\);/.test(playerJs), '选手端调用共享 computeCurrentBlinds(t)（与 store/screen 同源）');
  ok(!/const lvIdx = t\.currentLevel \|\| 0;/.test(playerJs), '选手端不再自行计算 lvIdx（改为共享函数）');

  // 2.9) 大屏/后台/选手端休息期盲注显示一致：store 休息开始即把 currentLevel 推进到下一级，blinds.current 即休息后级别，三端统一显示 current
  ok(!/isBreak && blinds\.next\) \? blinds\.next : blinds\.current/.test(screenJs), '大屏休息期主盲注直接使用 blinds.current（不再多跳一级）');
  ok(/const displayLevel = blinds\.current;/.test(screenJs), '大屏 displayLevel 采用 blinds.current（休息期也显示「休息后开始的级别」）');
  ok(!/displayLevel = \(t\.isOnBreak && blinds\.next\) \? blinds\.next : blinds\.current;/.test(adminJs), 'admin 不再在 break 时多跳一级到 blinds.next');

  // 2.10) 总览分组计数中 pending 用语与卡片徽章一致（统一为「待开始」，不得出现「未开始」）
  ok(/进行中\/待开始 \$\{"?liveCount"?\}/.test(adminJs) && /进行中\/待开始 \$\{"?liveCount"?\}/.test(screenJs), '总览分组计数 pending 统一为「待开始」（与卡片徽章一致）');

  // 2.11) 进圈口径一致：admin「ITM 名次」与大屏 footer 进圈数均须用 t.payoutPlaces（后台配置的奖励圈），不得回退旧百分比口径 stats.inMoney
  ok(/ITM 名次',\s*\(t\.payoutPlaces\s*\|\|\s*0\)/.test(adminJs), 'admin「ITM 名次」采用 t.payoutPlaces（与大屏进圈口径一致，不用旧百分比 inMoney）');
  ok(!/statCard\('ITM 名次', stats\.inMoney/.test(adminJs), 'admin「ITM 名次」不再直接使用 stats.inMoney（旧百分比口径）');
  ok(/const itmCount = \(t\.payoutPlaces \|\| 0\)/.test(screenJs), '大屏 footer 进圈数采用 t.payoutPlaces（唯一基准，不回退旧百分比 inMoney）');
  ok(!/itmCount = .*stats\.inMoney/.test(screenJs), '大屏 footer 进圈数不再回退 stats.inMoney（旧百分比口径）');

  // 2.12) 自定义奖励表行数上界三端一致：一律 max(payoutPlaces, 自定义奖励含正值的最大名次)
  //       否则「自定义奖励配在奖励圈之外的名次」会出现服务器已发放、但某一端不显示的错位。
  ok(/function maxCustomRewardIndex\(/.test(screenJs), '大屏提供 maxCustomRewardIndex 统一算法');
  ok(/const rowCount = Math\.max\(places, maxCustomRewardIndex\(custom\)\)/.test(screenJs), '大屏奖励表行数取 max(payoutPlaces, 自定义奖励最大名次)');
  ok(!/for \(let i = 0; i < places; i\+\+\)/.test(screenJs), '大屏奖励表不再以 payoutPlaces 为唯一上界');
  ok(/const rewardRows = Math\.max\(places, maxCustomRewardIndex\(custom\)\)/.test(screenJs), '大屏进圈名单上界与奖励表一致（含圈外自定义奖励名次）');
  ok(!/if \(!places\) \{\s*\n\s*el\.innerHTML = `<div class="empty-state" style="padding:16px;"><div class="title">暂无进圈名单/.test(screenJs), '大屏进圈名单不再仅凭 payoutPlaces=0 判空');
  ok(/const rowCount = Math\.max\(payoutPlaces, maxCustomIdx\)/.test(adminJs), '后台奖励表行数取 max(payoutPlaces, maxCustomIdx)');
  ok(/const rowCount = Math\.max\(payoutPlaces, maxCustomIdx\)/.test(playerJs), '选手端奖励表行数取 max(payoutPlaces, maxCustomIdx)');
  // 奖励圈标题在 payoutPlaces=0（仅自定义奖励）时不得显示「前 0 名」
  ok(!/奖励圈（前 \$\{payoutPlaces\} 名）/.test(playerJs), '选手端奖励圈标题不再硬编码「前 N 名」（避免 payoutPlaces=0 时显示前 0 名）');
  ok(/奖励圈\$\{payoutPlaces > 0 \?/.test(playerJs), '选手端奖励圈标题按 payoutPlaces 分支（0 时显示自定义奖励）');

  // 2.13) 服务器发奖：自定义奖励与奖励圈解耦，且发奖与历史快照共用同一计算函数
  const serverJs = fs.readFileSync(path.join(ROOT, 'server', 'sync-server.js'), 'utf8');
  ok(/computeRewardsForPosition\s*=\s*\(position\)\s*=>/.test(serverJs), '服务器提供统一奖励计算函数 computeRewardsForPosition');
  ok((serverJs.match(/computeRewardsForPosition\(/g) || []).length >= 2, 'computeRewardsForPosition 被发奖与历史快照两处共用');
  ok(!/inPayout\s*&&\s*Array\.isArray\(t\.customRewards\)/.test(serverJs), '服务器自定义奖励不再被 inPayout（奖励圈）门控');
  ok(/cash:\s*\(r\.inPayout\s*\|\|\s*r\.custom\.length\)/.test(serverJs), '历史快照 cash 覆盖「仅有自定义奖励」的名次');

  // 2.14) 选手存活/淘汰状态文案三端一致（统一「在赛 / 已淘汰」，禁止「比赛中 / 淘汰 / 存活」漂移）
  ok(/p\.status === 'eliminated' \? '已淘汰' : '在赛'/.test(adminJs), 'admin 比赛详情状态用「已淘汰/在赛」（与大屏一致）');
  ok(/status === 'eliminated' \? '已淘汰' : '在赛'/.test(playerJs.replace(/\s+/g, ' ')), '选手端状态用「已淘汰/在赛」（与大屏一致）');
  ok(!/p\.status === 'playing' \? '比赛中'/.test(playerJs), '选手端不再用「比赛中」（统一为在赛）');
  ok(!/p\.status === 'eliminated' \? '淘汰' : '存活'/.test(playerJs), '选手端不再用「淘汰/存活」（统一为已淘汰/在赛）');
  ok(!/p\.status === 'eliminated' \? '淘汰' : '存活'/.test(adminJs), 'admin 比赛详情不再用「淘汰/存活」（统一为已淘汰/在赛）');
  ok(/metaText = `第 \$\{p\.finishPosition \|\| \(i \+ 1\)\} 名 · 已淘汰`/.test(screenJs), '大屏排名对淘汰者显示「第N名 · 已淘汰」（finishPosition 口径）');

  // 2.15) 流水类型标签跨端一致（选手端历史流水须与 admin 文案基准相同，禁止「重买入/附加买入」漂移）
  const adminTx = (adminJs.match(/rebuy: '([^']*)', addon: '([^']*)'/g) || [])[0] || '';
  const playerTx = (playerJs.match(/rebuy: '([^']*)', addon: '([^']*)'/g) || [])[0] || '';
  ok(adminTx === playerTx, '选手端与 admin 的 rebuy/addon 流水标签一致（均为 Rebuy/Addon）', { adminTx, playerTx });
  ok(!/rebuy: '重买入'/.test(playerJs), '选手端不再用「重买入」（统一为 Rebuy）');
  ok(!/addon: '附加买入'/.test(playerJs), '选手端不再用「附加买入」（统一为 Addon）');
  // 报名/退赛/充值等基础标签三端同源（admin 多处以同一映射块定义）
  ok(/rebuy: 'Rebuy', addon: 'Addon'/.test(adminJs)
    && /const txTypeMap\d*\s*=\s*GLOBAL_TX_LABELS/.test(adminJs), 'admin 流水标签基准为 Rebuy/Addon（收敛于 GLOBAL_TX_LABELS）');

  // 2.16) 人数计数指标文案三端一致（报名人数 / 剩余，禁止「幸存/参与人数」漂移）
  ok(/报名人数/.test(playerJs), '选手端总参赛人数标签为「报名人数」（与 admin/大屏一致）');
  ok(!/参与人数/.test(playerJs), '选手端不再用「参与人数」（统一为报名人数）');
  ok((playerJs.match(/剩余/g) || []).length >= 1, '选手端存活人数标签为「剩余」（与 admin「剩余人数」/大屏一致）');
  ok(!/'幸存'/.test(playerJs), '选手端不再用「幸存」（统一为剩余）');
  ok(/剩余人数/.test(adminJs), 'admin 报名人数统计卡用「剩余人数」基准');
  ok(/报名人数/.test(adminJs), 'admin 报名人数标签为「报名人数」（与选手端一致）');

  // 3) 运行时：启动临时服务器验证静态资源可访问
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-ent-'));
  const child = spawn('node', ['server/sync-server.js'], {
    cwd: ROOT,
    env: { ...process.env, DATA_DIR: dataDir, PORT: String(PORT) },
    stdio: 'ignore',
    windowsHide: true,
  });

  let up = false;
  try {
    up = await waitPort();
  } catch (e) { /* ignore */ }

  try {
    if (!up) {
      ok(false, '服务器启动并监听端口', '未能在预期时间内连通 ' + PORT);
    } else {
      ok(true, '服务器启动并监听端口');

      const r = await get('/screen.html?id=dummy123');
      ok(r.code === 200 && r.body.length > 0, 'screen.html?id= 可访问');

      const adminRes = await get('/js/admin.js');
      ok(adminRes.code === 200 && /entertainment_squid/.test(adminRes.body), '运行时 admin.js 含娱乐赛类型');

      const screenRes = await get('/js/screen.js');
      ok(screenRes.code === 200 && /getScreenUrlId/.test(screenRes.body), '运行时 screen.js 含 URL 参数读取');
    }
  } finally {
    try { child.kill(); } catch (e) { /* ignore */ }
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }

  console.log('');
  console.log(`结果: ${pass} 通过, ${fail} 失败`);
  process.exit(fail === 0 ? 0 : 1);
})();
