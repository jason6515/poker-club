/**
 * 全站通知（公告）+ 注册用户互看限制 回归守卫
 * ================================================
 * 1. 通知配置：/api/config 下发 notice（默认关闭）；GET/POST /api/admin/notice 读写；
 *    开启时内容不得为空（400）；开关关闭时 /api/config 的 notice.enabled=false。
 * 2. 小程序侧静态：app.js 具备 maybeShowNotice（仅登录且开启时弹一次）；各 Tab 页 onShow 调用；
 *    后台系统设置含「📢 通知」卡片与保存逻辑。
 * 3. 互看限制：/api/user-profile 对「非本人且非管理员」只返回统计，recentHistory 必须为空；
 *    小程序 rank 弹层不含「查看完整资料」；profile 页对非本人隐藏「最近战绩」。
 * 4. 大屏分区标题：screen.html 用「参赛选手」而非「选手排名」。
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const PORT = parseInt(process.env.PORT || '19161', 10);
const BASE = `http://127.0.0.1:${PORT}`;

let pass = 0, fail = 0;
function ok(name, cond, detail) {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (detail !== undefined ? '  -> ' + JSON.stringify(detail) : '')); }
}
function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'poker-notice-')); }
function req(method, p, body, token) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const r = http.request(`${BASE}${p}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}), ...(token ? { 'x-admin-token': token } : {}) },
    }, (res) => {
      let buf = '';
      res.on('data', (c) => (buf += c));
      res.on('end', () => { let j; try { j = JSON.parse(buf); } catch { j = buf; } resolve({ status: res.statusCode, json: j }); });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}
function waitServer() {
  return new Promise((resolve) => {
    const t = setInterval(async () => { try { const r = await req('GET', '/api/admin/status'); if (r.status === 200) { clearInterval(t); resolve(); } } catch (e) {} }, 400);
    setTimeout(() => { clearInterval(t); resolve(); }, 15000);
  });
}

(async () => {
  const dataDir = tmpDir();
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ ticketPrice: 100, apiKey: '' }));
  const child = spawn(process.execPath, ['server/sync-server.js'], {
    cwd: ROOT,
    env: { ...process.env, DATA_DIR: dataDir, PORT: String(PORT), POKER_API_KEY_DISABLED: '1' },
    stdio: 'ignore', windowsHide: true,
  });
  try {
    await waitServer();

    console.log('=== 1. 通知配置读写 ===');
    let s = await req('POST', '/api/admin/setup', { username: 'admin', password: 'admin123' });
    const token = s.json.token;
    ok('管理员初始化成功', !!token, s.json);

    s = await req('GET', '/api/config');
    ok('/api/config 返回 notice 且默认关闭', s.json.notice && s.json.notice.enabled === false, s.json.notice);

    s = await req('GET', '/api/admin/notice', null, token);
    ok('GET /api/admin/notice 返回 200', s.status === 200, s.status);
    ok('通知默认关闭', s.json.notice && s.json.notice.enabled === false, s.json.notice);

    s = await req('POST', '/api/admin/notice', { notice: { enabled: true, title: '公告', content: '' } }, token);
    ok('开启但内容为空 → 400', s.status === 400, s.status);

    s = await req('POST', '/api/admin/notice', { notice: { enabled: true, title: '本周安排', content: '第一行\n第二行' } }, token);
    ok('保存开启的通知 → 200', s.status === 200 && s.json.notice.enabled === true, s.json);

    s = await req('GET', '/api/config');
    ok('/api/config 下发 notice.enabled=true', s.json.notice && s.json.notice.enabled === true, s.json.notice);
    ok('/api/config 下发通知标题', s.json.notice && s.json.notice.title === '本周安排', s.json.notice && s.json.notice.title);
    ok('/api/config 下发通知内容（含换行）', s.json.notice && s.json.notice.content.indexOf('第二行') >= 0, s.json.notice && s.json.notice.content);

    s = await req('POST', '/api/admin/notice', { notice: { enabled: false, title: '本周安排', content: '第一行\n第二行' } }, token);
    ok('关闭通知 → 200 且 enabled=false', s.status === 200 && s.json.notice.enabled === false, s.json);
    s = await req('GET', '/api/config');
    ok('关闭后 /api/config notice.enabled=false', s.json.notice && s.json.notice.enabled === false, s.json.notice);

    s = await req('GET', '/api/admin/notice', null, null);
    ok('未登录读取通知被拒（401）', s.status === 401, s.status);

    console.log('=== 2. 注册用户互看限制（/api/user-profile）===');
    const tstamp = Date.now().toString().slice(-6); // 保证邮箱唯一（注册后邮箱不可重复）
    let a = await req('POST', '/api/register', { nickname: '甲', phone: '13800001001', email: 'notice-a' + tstamp + '@test.local', password: 'abc123' });
    ok('注册用户甲成功（邮箱必填 + 手机号必填）', !!a.json.token, a.json);
    let b = await req('POST', '/api/register', { nickname: '乙', phone: '13800001002', email: 'notice-b' + tstamp + '@test.local', password: 'abc123' });
    ok('注册用户乙成功', !!b.json.token, b.json);
    const aId = a.json.user && (a.json.user.memberNo || a.json.user.id);
    const bId = b.json.user && (b.json.user.memberNo || b.json.user.id);

    // 甲查看乙的档案：不得拿到详细战绩；只保留统计；不得暴露手机/邮箱/账号名
    s = await req('GET', '/api/user-profile/' + encodeURIComponent(bId) + '?token=' + a.json.token);
    ok('甲查乙档案 → 200', s.status === 200, s.status);
    ok('甲查乙：recentHistory 必须为空数组', Array.isArray(s.json.recentHistory) && s.json.recentHistory.length === 0, s.json.recentHistory);
    ok('甲查乙：仅返回统计（participations 在场）', s.json.user && s.json.user.stats && typeof s.json.user.stats.participations === 'number', s.json.user && s.json.user.stats);
    ok('甲查乙：不暴露手机号', !s.json.user || s.json.user.phone === undefined, s.json.user && s.json.user.phone);
    ok('甲查乙：不暴露邮箱', !s.json.user || s.json.user.email === undefined, s.json.user && s.json.user.email);

    // 匿名查看：同样无明细
    s = await req('GET', '/api/user-profile/' + encodeURIComponent(bId));
    ok('匿名查乙：recentHistory 为空数组', Array.isArray(s.json.recentHistory) && s.json.recentHistory.length === 0, s.json.recentHistory);

    // 本人查看自己：走完整信息（canSeeFull），recentHistory 字段存在
    s = await req('GET', '/api/user-profile/' + encodeURIComponent(aId) + '?token=' + a.json.token);
    ok('甲查自己 → 200 且 recentHistory 为数组', s.status === 200 && Array.isArray(s.json.recentHistory), s.json && s.json.recentHistory);

    console.log('=== 3. 小程序 / 后台 / 大屏 静态守卫 ===');
    const appJs = fs.readFileSync(path.join(ROOT, 'wechat-poker', 'app.js'), 'utf8');
    ok('app.js 具备 maybeShowNotice()', /maybeShowNotice\s*\(/.test(appJs));
    ok('app.js 仅在开启时弹窗（notice.enabled 判定）', /!n\.enabled/.test(appJs) || /n\.enabled/.test(appJs));
    ok('app.js 仅已登录（注册用户）弹窗', /getUserToken\(\)/.test(appJs));
    ok('app.js 每次启动只弹一次（noticeShown）', /noticeShown/.test(appJs));
    for (const p of ['events', 'rank', 'history', 'mine']) {
      const src = fs.readFileSync(path.join(ROOT, 'wechat-poker', 'pages', p, p + '.js'), 'utf8');
      ok(`${p}.js onShow 调用 maybeShowNotice`, /maybeShowNotice\(\)/.test(src));
    }
    const adminJs = fs.readFileSync(path.join(ROOT, 'js', 'admin.js'), 'utf8');
    ok('admin.js 含「📢 通知」设置卡片', adminJs.indexOf('通知（公告）') >= 0);
    ok('admin.js 含 saveNotice / loadNoticePanel', /function saveNotice/.test(adminJs) && /function loadNoticePanel/.test(adminJs));
    ok('admin.js 调用 /api/admin/notice', /\/api\/admin\/notice/.test(adminJs));

    const rankWxml = fs.readFileSync(path.join(ROOT, 'wechat-poker', 'pages', 'rank', 'rank.wxml'), 'utf8');
    ok('rank 弹层已移除「查看完整资料」', rankWxml.indexOf('查看完整资料') < 0);

    const profWxml = fs.readFileSync(path.join(ROOT, 'wechat-poker', 'pages', 'profile', 'profile.wxml'), 'utf8');
    ok('profile 页非本人整块不渲染「最近战绩」（canViewHistory 守卫，无提示文案）',
      /wx:if="\{\{canViewHistory\}\}"/.test(profWxml) && profWxml.indexOf('仅本人可查看') < 0);
    const profJs = fs.readFileSync(path.join(ROOT, 'wechat-poker', 'pages', 'profile', 'profile.js'), 'utf8');
    ok('profile.js 按服务端 canViewHistory 判定（不再自行猜身份）',
      /const canViewHistory = !!res\.canViewHistory/.test(profJs) && !/session\.getUser\(\)/.test(profJs));

    const playerJs = fs.readFileSync(path.join(ROOT, 'js', 'player.js'), 'utf8');
    ok('web 选手端档案非本人整块不渲染「最近战绩」，且不出现提示文案',
      /const canViewHistory = !!data\.canViewHistory/.test(playerJs) && playerJs.indexOf('仅本人可查看详细战绩') < 0);
    ok('web 选手端档案请求携带 token（服务端才能识别「本人」并下发自己的战绩）',
      /\/api\/user-profile\/' \+ encodeURIComponent\(memberNoOrId\) \+ \(token \? '\?token='/.test(playerJs));
    ok('服务端 /api/user-profile 下发权威可见性标记 canViewHistory',
      /canViewHistory: canSeeFull/.test(fs.readFileSync(path.join(ROOT, 'server', 'sync-server.js'), 'utf8')));

    const detailWxss = fs.readFileSync(path.join(ROOT, 'wechat-poker', 'pages', 'detail', 'detail.wxss'), 'utf8');
    ok('detail.wxss 参赛人员为卡片式（border-radius + border）', /\.rank-line\s*\{[^}]*border-radius/.test(detailWxss) && /\.rank-line\s*\{[^}]*border:/.test(detailWxss));

    const screenHtml = fs.readFileSync(path.join(ROOT, 'screen.html'), 'utf8');
    ok('大屏标题为「参赛选手」', screenHtml.indexOf('参赛选手') >= 0);
    ok('大屏不再出现「选手排名」标题', !/&#127942; 选手排名|🏆 选手排名/.test(screenHtml));

    console.log('');
    console.log(`结果: ${pass} 通过, ${fail} 失败`);
    process.exitCode = fail === 0 ? 0 : 1;
  } catch (e) {
    console.error('测试异常:', e);
    process.exitCode = 2;
  } finally {
    try { child.kill(); } catch (e) {}
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (e) {}
  }
})();
