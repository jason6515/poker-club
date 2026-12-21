/**
 * 赛季双口径统计 / 操作日志补全 / 批量邮件 回归守卫
 * ================================================
 * 覆盖：
 *   1. 操作日志补全：新功能（API 密钥 / 赛季配置 / 全站通知 / 邮件测试 / 批量邮件）均写入 operation_logs，
 *      且可通过 /api/admin/operation-logs?action= 过滤查到
 *   2. 双口径统计：/api/me 与 /api/me/history 返回 stats.season（本赛季）+ stats.lifetime（累计），
 *      且 /api/me/history 支持 ?season= 过滤（count/total、seasons 列表）
 *   3. 批量邮件：/api/admin/email/bulk 校验（未勾选/无主题/无内容 → 400；未登录 → 401）、
 *      成功发送统计（jsonTransport 测试模式）、跳过无邮箱用户、关闭 SMTP 后拒绝发送
 *
 * 自带服务器（临时 DATA_DIR + 固定端口），可独立运行；run-all.sh 亦会调度。
 */
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const PORT = parseInt(process.env.PORT || '19162', 10);
const BASE = `http://127.0.0.1:${PORT}`;

let pass = 0, fail = 0;
function ok(name, cond, detail) {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (detail !== undefined ? '  -> ' + JSON.stringify(detail) : '')); }
}
function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'poker-stats-')); }
function req(method, p, body, token, extraHeaders) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const r = http.request(`${BASE}${p}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
        ...(token ? { 'x-admin-token': token } : {}),
        ...(extraHeaders || {}),
      },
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
// 与服务端 hashPassword 同算法（scrypt + 盐），用于预置可登录的注册用户
function hashPassword(pwd) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(pwd), salt, 64).toString('hex');
  return salt + ':' + hash;
}

// S1 = 2026 春季（1-3 月）；S2 = 2026 夏季（4-6 月）
const SEASONS = [
  { id: 'S1', name: '2026 春季赛', startAt: '2026-01-01T00:00:00.000Z', endAt: '2026-03-31T23:59:59.000Z', note: '', archived: false },
  { id: 'S2', name: '2026 夏季赛', startAt: '2026-04-01T00:00:00.000Z', endAt: '2026-06-30T23:59:59.000Z', note: '', archived: false },
];
// u_seed1：S1 两场（冠 1 次、进圈 2 次、100 分）+ S2 一场（进圈 1 次、30 分）；累计 3 场 / 130 分
const USERS = [
  {
    id: 'u_seed1', nickname: '甲选手', phone: '13800002001', passwordHash: hashPassword('abc123'),
    memberNo: 1, disabled: false, championCards: 0, token: null,
    email: 'jia@club.test', emailVerified: true,
    history: [
      { tournamentId: 't1', tournamentName: '春季1', tournamentType: 'daily', finishedAt: '2026-02-01T12:00:00.000Z', date: '2026-02-01T12:00:00.000Z', position: 1, points: 60, cashed: true, seasonId: 'S1' },
      { tournamentId: 't2', tournamentName: '春季2', tournamentType: 'daily', finishedAt: '2026-03-01T12:00:00.000Z', date: '2026-03-01T12:00:00.000Z', position: 5, points: 40, cashed: true, seasonId: 'S1' },
      { tournamentId: 't3', tournamentName: '夏季1', tournamentType: 'daily', finishedAt: '2026-05-01T12:00:00.000Z', date: '2026-05-01T12:00:00.000Z', position: 3, points: 30, cashed: true, seasonId: 'S2' },
    ],
  },
  {
    id: 'u_seed2', nickname: '乙选手', phone: '13800002002', passwordHash: hashPassword('abc123'),
    memberNo: 2, disabled: false, championCards: 0, token: null,
    email: '', emailVerified: false, // 无邮箱 → 批量邮件应计入「跳过」
    history: [
      { tournamentId: 't4', tournamentName: '夏季2', tournamentType: 'daily', finishedAt: '2026-05-20T12:00:00.000Z', date: '2026-05-20T12:00:00.000Z', position: 2, points: 50, cashed: true, seasonId: 'S2' },
    ],
  },
];
const EMAIL_CFG = { enabled: true, jsonTransport: true, host: '', port: 465, secure: true, user: 'noreply@club.test', from: 'noreply@club.test', pass: '' };

(async () => {
  const dataDir = tmpDir();
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
    ticketPrice: 100, apiKey: '', seasons: SEASONS, defaultSeasonId: 'S2', email: EMAIL_CFG,
  }));
  fs.writeFileSync(path.join(dataDir, 'users.json'), JSON.stringify(USERS));
  const child = spawn(process.execPath, ['server/sync-server.js'], {
    cwd: ROOT,
    env: { ...process.env, DATA_DIR: dataDir, PORT: String(PORT), POKER_API_KEY_DISABLED: '1' },
    stdio: 'ignore', windowsHide: true,
  });
  try {
    await waitServer();

    const su = await req('POST', '/api/admin/setup', { username: 'admin', password: 'admin123' });
    const token = su.json.token;
    ok('管理员初始化成功（超管）', !!token, su.json);

    // ---------- 1. 操作日志：新功能均留痕 ----------
    console.log('=== 1. 操作日志补全（新功能操作均写入 operation_logs）===');
    const before = await req('GET', '/api/admin/operation-logs?pageSize=100', null, token);
    const beforeTotal = (before.json && before.json.total) || 0;

    // 轮换 API 密钥属敏感操作：需先过超管身份验证取得一次性特权票据
    const { superTicketHeaders } = require('./lib-super-auth');
    const shKey = await superTicketHeaders(BASE, token);
    const k = await req('POST', '/api/admin/api-key', { apiKey: 'test-key-1234567890' }, token, shKey);
    ok('轮换 API 密钥成功', k.status === 200 && !!k.json.apiKey, k.json);

    const sv = SEASONS.concat([{ id: 'S3', name: '2026 秋季赛', startAt: '2026-07-01T00:00:00.000Z', endAt: '2026-09-30T23:59:59.000Z' }]);
    const s3 = await req('POST', '/api/admin/seasons', { seasons: sv, defaultSeasonId: 'S3' }, token);
    ok('保存赛季配置成功', s3.status === 200, s3.json);

    const nt = await req('POST', '/api/admin/notice', { notice: { enabled: true, title: '测试通知', content: '正文内容' } }, token);
    ok('保存通知成功', nt.status === 200 && nt.json.notice && nt.json.notice.enabled === true, nt.json);

    const et = await req('POST', '/api/admin/email-test', { to: 'someone@club.test' }, token);
    ok('发送测试邮件成功（jsonTransport）', et.status === 200, et.json);

    // 校验各类日志齐全
    for (const [action, label] of [['update_api_key', '更新密钥'], ['update_seasons', '赛季配置'], ['update_notice', '更新通知'], ['email_test', '邮件测试']]) {
      const lg = await req('GET', '/api/admin/operation-logs?pageSize=100&action=' + action, null, token);
      ok(`操作日志含「${label}」(${action})`, lg.status === 200 && lg.json.total >= 1, lg.json && lg.json.total);
    }
    const afterAny = await req('GET', '/api/admin/operation-logs?pageSize=100', null, token);
    ok('操作日志总数增加（>= +4）', (afterAny.json.total - beforeTotal) >= 4, [beforeTotal, afterAny.json.total]);
    const klog = await req('GET', '/api/admin/operation-logs?pageSize=5&action=update_api_key', null, token);
    ok('密钥日志不含明文密钥（只记指纹）', JSON.stringify(klog.json.logs).indexOf('test-key-1234567890') < 0, (klog.json.logs || [])[0] && (klog.json.logs || [])[0].details);

    // ---------- 2. 双口径统计（本赛季 / 累计） ----------
    console.log('=== 2. 双口径统计（stats.season / stats.lifetime）===');
    const login = await req('POST', '/api/login', { account: '13800002001', password: 'abc123' });
    ok('注册用户登录成功', login.status === 200 && !!login.json.token, login.json);
    const utoken = login.json.token;

    // 注意：测试 1 已把默认赛季改为 S3，故此处「默认展示赛季」应等于当前 defaultSeasonId
    const defSeason = s3.json.defaultSeasonId;
    let me = await req('GET', `/api/me?token=${encodeURIComponent(utoken)}`);
    ok('/api/me 返回 stats.season', !!me.json.user.stats.season, me.json.user.stats);
    ok('/api/me 返回 stats.lifetime', !!me.json.user.stats.lifetime, me.json.user.stats);
    ok('默认展示赛季 = 当前默认赛季（S3）', me.json.user.stats.season.seasonId === defSeason, [me.json.user.stats.season.seasonId, defSeason]);
    ok('默认赛季（S3）无战绩 → 参赛 0 / 积分 0', me.json.user.stats.season.participations === 0 && me.json.user.stats.season.points === 0, me.json.user.stats.season);
    ok('累计参赛 3 场', me.json.user.stats.lifetime.participations === 3, me.json.user.stats.lifetime);
    ok('累计积分 130', me.json.user.stats.lifetime.points === 130, me.json.user.stats.lifetime.points);

    let h = await req('GET', `/api/me/history?token=${encodeURIComponent(utoken)}&season=S2`);
    ok('/api/me/history 返回 200', h.status === 200, h.status);
    ok('S2 明细 1 条 / 总数 3 条', h.json.count === 1 && h.json.total === 3, [h.json.count, h.json.total]);
    ok('S2 赛季名回传', h.json.seasonName === '2026 夏季赛', h.json.seasonName);
    ok('返回赛季列表（3 个：S1/S2/S3）', (h.json.seasons || []).length === 3, (h.json.seasons || []).map(s => s.id));
    ok('S2 统计参赛 1 / 积分 30', h.json.stats.season.participations === 1 && h.json.stats.season.points === 30, h.json.stats.season);

    h = await req('GET', `/api/me/history?token=${encodeURIComponent(utoken)}&season=S1`);
    ok('S1 明细 2 条', h.json.count === 2 && h.json.total === 3, [h.json.count, h.json.total]);
    ok('S1 统计：参赛 2 / 进圈 2 / 冠军 1 / 积分 100', h.json.stats.season.participations === 2 && h.json.stats.season.cashes === 2 && h.json.stats.season.wins === 1 && h.json.stats.season.points === 100, h.json.stats.season);

    h = await req('GET', `/api/me/history?token=${encodeURIComponent(utoken)}&season=__all__`);
    ok('__all__ 明细 3 条', h.json.count === 3 && h.json.total === 3, [h.json.count, h.json.total]);
    ok('__all__ 赛季统计 == 累计统计', h.json.stats.season.participations === h.json.stats.lifetime.participations && h.json.stats.season.points === h.json.stats.lifetime.points, [h.json.stats.season, h.json.stats.lifetime]);

    h = await req('GET', `/api/me/history?token=${encodeURIComponent(utoken)}&season=NOT_EXIST`);
    ok('非法赛季回退到默认展示赛季（S3）', h.json.seasonId === defSeason, [h.json.seasonId, defSeason]);
    const bad = await req('GET', '/api/me/history?token=bad-token');
    ok('无效 token 被拒（401）', bad.status === 401, bad.status);

    // ---------- 3. 批量邮件 ----------
    console.log('=== 3. 批量邮件（/api/admin/email/bulk）===');
    const noAuth = await req('POST', '/api/admin/email/bulk', { userIds: ['u_seed1'], subject: 's', content: 'c' });
    ok('未登录发送被拒（401）', noAuth.status === 401, noAuth.status);

    let be = await req('POST', '/api/admin/email/bulk', { userIds: [], subject: 's', content: 'c' }, token);
    ok('未勾选用户 → 400', be.status === 400, be.json);
    be = await req('POST', '/api/admin/email/bulk', { userIds: ['u_seed1'], subject: '', content: 'c' }, token);
    ok('缺主题 → 400', be.status === 400, be.json);
    be = await req('POST', '/api/admin/email/bulk', { userIds: ['u_seed1'], subject: 's', content: '' }, token);
    ok('缺内容 → 400', be.status === 400, be.json);

    be = await req('POST', '/api/admin/email/bulk', { userIds: ['u_seed1', 'u_seed2', 'u_nobody'], subject: '赛事通知', content: '本周六 19:00 开赛\n请准时到场' }, token);
    ok('群发返回 200', be.status === 200, be.json);
    ok('成功 1 封（仅 u_seed1 有邮箱）', be.json.sent === 1, be.json);
    ok('跳过 2 位（无邮箱 + 不存在）', be.json.skipped === 2, be.json);
    ok('失败 0', be.json.failed === 0, be.json);
    ok('total = 3', be.json.total === 3, be.json.total);
    const bl = await req('GET', '/api/admin/operation-logs?pageSize=5&action=bulk_email', null, token);
    ok('批量邮件写入操作日志', bl.json.total >= 1, bl.json && bl.json.total);
    ok('日志含主题与成功数', /赛事通知/.test(JSON.stringify(bl.json.logs)) && /成功 1/.test(JSON.stringify(bl.json.logs)), (bl.json.logs || [])[0] && (bl.json.logs || [])[0].details);

    // 关闭 SMTP → 拒绝发送
    const off = await req('POST', '/api/admin/email-config', { enabled: false, host: '', user: '', from: '' }, token);
    ok('关闭邮件服务成功', off.status === 200 && off.json.config.enabled === false, off.json);
    be = await req('POST', '/api/admin/email/bulk', { userIds: ['u_seed1'], subject: 's', content: 'c' }, token);
    ok('SMTP 未启用 → 400 且提示配置', be.status === 400 && /邮件服务未启用/.test(String(be.json.error)), be.json);

    // ---------- 4. 总计口径（排行榜 lifetime + 各端「总计在前、赛季在后」静态守卫） ----------
    console.log('=== 4. 总计口径（排行榜 lifetime + 各端展示顺序）===');
    const rk = await req('GET', '/api/rankings?season=S1');
    const row = (rk.json.rankings || []).find(r => r.id === 'u_seed1');
    ok('排行榜行含 lifetime 总计对象', !!(row && row.lifetime), row && row.lifetime);
    ok('总计：参赛 3 / 进圈 3 / 冠军 1 / 积分 130',
      row && row.lifetime.participations === 3 && row.lifetime.cashes === 3 && row.lifetime.wins === 1 && row.lifetime.points === 130,
      row && row.lifetime);
    ok('S1 行仍为赛季口径（参赛 2 / 积分 100）', row && row.participations === 2 && row.points === 100, row && [row.participations, row.points]);

    const readSrc = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
    const adminSrc = readSrc('js/admin.js');
    const playerSrc = readSrc('js/player.js');
    const mineWxml = readSrc('wechat-poker/pages/mine/mine.wxml');
    const histWxml = readSrc('wechat-poker/pages/history/history.wxml');
    const profWxml = readSrc('wechat-poker/pages/profile/profile.wxml');
    const rankWxml = readSrc('wechat-poker/pages/rank/rank.wxml');

    // 「榜单排名」页表头必须同时给出两套口径：赛季（当前所选赛季）与总计（终身累计）
    const thRow = (adminSrc.match(/<tr><th>排名<\/th>[\s\S]{0,1400}?<\/tr>/) || [''])[0];
    ok('后台榜单排名含总计列（总积分/总参赛/总进圈/总冠军）',
      thRow.length > 0 && ['总积分', '总参赛', '总进圈', '总冠军'].every(l => thRow.includes(l)), thRow.slice(0, 160));
    ok('后台榜单排名同时保留赛季列（赛季积分/赛季参赛/赛季进圈/赛季冠军）',
      ['赛季参赛', '赛季进圈', '赛季冠军'].every(l => thRow.includes(l))
      && /isMetric \? '' : '赛季'/.test(adminSrc),   // 榜首列：积分类榜单加「赛季」前缀，维度榜不加
      thRow.slice(0, 160));
    ok('后台选手档案含「总参赛」与「赛季参赛」两行',
      /总参赛/.test(adminSrc) && /赛季参赛/.test(adminSrc), '');
    ok('后台「选手战绩排行」表头随赛季口径变化（colPfx 动态前缀：全部累计=总 / 选赛季=赛季）',
      /t-num">\$\{colPfx\}参赛</.test(adminSrc) && /t-num">\$\{colPfx\}进圈</.test(adminSrc) && /t-num">\$\{colPfx\}冠军</.test(adminSrc) &&
      /const colPfx = _statsSeason === '__all__' \? '总' : '赛季'/.test(adminSrc), '');
    ok('后台赛事统计含年份/赛季筛选（默认最新赛季，「全部年份」=全部赛事累计）',
      /function ensureStatsSeasons/.test(adminSrc) && /onStatsSeasonChange/.test(adminSrc) && /onStatsYearChange/.test(adminSrc) &&
      /默认统计最新赛季/.test(adminSrc), '');
    ok('后台赛事统计按所选赛季过滤（服务器请求与本地赛事聚合同口径）',
      /\/api\/rankings\?season=' \+ encodeURIComponent\(_statsSeason/.test(adminSrc) &&
      /_statsTournamentSeasonId\(t\) === _statsSeason/.test(adminSrc), '');
    ok('网页选手端「我的」含总计四项且统计分两排',
      /总参赛/.test(playerSrc) && /总进圈/.test(playerSrc) && /总冠军/.test(playerSrc) && /总积分/.test(playerSrc) && /本赛季参赛/.test(playerSrc), '');
    ok('网页选手端「我的战绩」标题含总计场次对比',
      /历史成绩 · /.test(playerSrc) && /总计 \$\{total\} 场/.test(playerSrc), '');

    const orderedOk = (src) => src.indexOf('总参赛') >= 0 && src.indexOf('本赛季参赛') > src.indexOf('总参赛');
    ok('小程序 mine：总计在前、本赛季在后', orderedOk(mineWxml), '');
    ok('小程序 history：总计在前、本赛季在后', orderedOk(histWxml), '');
    ok('小程序 profile：总计在前、本赛季在后', orderedOk(profWxml), '');
    ok('小程序 mine 总计用 lifetime.len 口径（stats.lifetime）', /stats\.lifetime\.participations/.test(mineWxml) && /stats\.season\.participations/.test(mineWxml), '');
    ok('小程序 rank 摘要显示总计（myRank.lifetime）', /myRank\.lifetime/.test(rankWxml), '');

    // ---------- 5. 数据关联：列表列口径一致 + 档案分区 + 赛季区间 ----------
    console.log('=== 5. 数据关联（列表口径一致 / 档案分区 / 赛季区间）===');
    ok('/api/me 返回赛季区间（seasonStartAt / seasonEndAt）',
      !!me.json.user.seasonStartAt && !!me.json.user.seasonEndAt,
      [me.json.user.seasonStartAt, me.json.user.seasonEndAt]);
    ok('区间字段来自当前展示赛季（S3 起止）',
      String(me.json.user.seasonStartAt).indexOf('2026-07-01') === 0, me.json.user.seasonStartAt);

    ok('注册用户列表段位列口径一致（本赛季积分 + 总积分）',
      adminSrc.indexOf('分 · 总 ${_suLPts} 分') >= 0 && adminSrc.indexOf('const _suTag =') >= 0, '');
    ok('注册用户列表段位徽章用 tier（本赛季评级）',
      /tier\.tierIcon.*tier\.tierName/.test(adminSrc), '');
    ok('本地会员列表标注总计口径（无赛季）',
      adminSrc.indexOf('总 ${m.points || 0} 分（本地会员无赛季）') >= 0, '');
    ok('选手档案按「总计 / 本赛季」分区展示',
      adminSrc.indexOf('pp-sec-head') >= 0 && adminSrc.indexOf('pp-sec-sub') >= 0, '');
    ok('档案分区含赛季名与区间', adminSrc.indexOf('_fmtD(u.seasonStartAt)') >= 0, '');
    ok('档案分区含亚军 / 季军 / 进圈率补充行', adminSrc.indexOf('总亚军') >= 0 && adminSrc.indexOf('赛季进圈率') >= 0, '');
    ok('档案分区样式已在 admin.css 定义', readSrc('css/admin.css').indexOf('.pp-sec-head') >= 0, '');

    console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  } finally {
    try { child.kill(); } catch (e) {}
  }
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('测试异常：', e); process.exit(1); });
