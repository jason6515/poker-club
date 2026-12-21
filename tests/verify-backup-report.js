/**
 * - 真服务器：管理员设置/登录、注册用户、充值/发门票/发月票 → 全局流水聚合、
 *   立即导出报表（csv+html）、文件列表与下载、一键备份、恢复导入、登录会话失效后重新登录。
 * - 模块单测：report-tools shouldRun/nextRunAt（daily/weekly/custom）。
 * 运行: PORT=19134 node tests/verify-backup-report.js
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const ROOT = path.resolve(__dirname, '..');
const PORT = process.env.PORT || 19134;
const BASE = `http://127.0.0.1:${PORT}`;

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}`, extra !== undefined ? JSON.stringify(extra).slice(0, 220) : ''); }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function req(method, p, body, token) {
  return new Promise((resolve) => {
    const data = body ? JSON.stringify(body) : null;
    const r = http.request(BASE + p, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { 'x-admin-token': token } : {}),
        ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(buf.toString('utf8')); } catch (e) { /* 二进制 */ }
        resolve({ status: res.statusCode, headers: res.headers, json, buf });
      });
    });
    r.on('error', () => resolve({ status: 0, json: null, buf: Buffer.alloc(0) }));
    if (data) r.write(data);
    r.end();
  });
}

const moduleTools = require('../server/report-tools.js');

async function run() {
  console.log('\n===== A. report-tools 定时任务单测 =====');
  const now = new Date('2026-09-05T10:00:00+08:00').getTime();
  const lastYesterday = new Date('2026-09-04T09:00:01+08:00').getTime();
  const dailyCfg = { enabled: true, freq: 'daily', hour: 9, minute: 0, weekDay: 1, monthDay: 1, month: 1, everyDays: 7 };
  const lastToday = new Date('2026-09-05T09:00:01+08:00').getTime(); // 今天 09:00 已跑
  ok('daily：今天 09:00 已跑 → 现在不重复，下次为明天 9 点',
    moduleTools.shouldRun(dailyCfg, lastToday, now) === false
    && moduleTools.nextRunAt(dailyCfg, lastToday, now) === new Date('2026-09-06T09:00:00+08:00').getTime(),
    moduleTools.nextRunAt(dailyCfg, lastToday, now));
  ok('daily：错过今天 09:00（最后跑在昨天）→ 现在补跑', moduleTools.shouldRun(dailyCfg, lastYesterday, now) === true);
  const weeklyCfg = { enabled: true, freq: 'weekly', hour: 8, minute: 30, weekDay: 1, monthDay: 1, month: 1, everyDays: 7 };
  const lastMon = new Date('2026-08-31T08:30:01+08:00').getTime(); // 周一
  ok('weekly：上周一已跑 → 下周一 08:30 执行（9/7）',
    moduleTools.nextRunAt(weeklyCfg, lastMon, now) === new Date('2026-09-07T08:30:00+08:00').getTime(),
    moduleTools.nextRunAt(weeklyCfg, lastMon, now));
  const customCfg = { enabled: true, freq: 'custom', everyDays: 2, hour: 22, minute: 0, monthDay: 1, month: 1, weekDay: 1 };
  const customBase = new Date('2026-09-05T22:00:01+08:00').getTime();
  ok('custom：每 2 天 → 距上次 +2 天', moduleTools.nextRunAt(customCfg, customBase, now) === customBase + 2 * 86400000,
    moduleTools.nextRunAt(customCfg, customBase, now));
  ok('禁用任务不应执行', moduleTools.shouldRun({ ...dailyCfg, enabled: false }, null, now) === false);

  console.log('\n===== B. 服务器端到端 =====');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-bk-'));
  const child = spawn(process.execPath, ['server/sync-server.js'], {
    cwd: ROOT, env: { ...process.env, DATA_DIR: dataDir, PORT: String(PORT) }, stdio: 'ignore', windowsHide: true,
  });
  let token = null;
  try {
    // 等待就绪
    let ready = false;
    for (let i = 0; i < 40; i++) {
      const r = await req('GET', '/api/tournaments');
      if (r.status) { ready = true; break; }
      await sleep(250);
    }
    ok('服务器启动就绪', ready);

    // 管理员初始化（可能已存在则登录）
    let r = await req('POST', '/api/admin/setup', { username: 'root', password: 'root123' });
    if (!r.json || !r.json.token) {
      r = await req('POST', '/api/admin/login', { username: 'root', password: 'root123' });
    }
    token = (r.json || {}).token || null;
    ok('超级管理员就绪', !!token, r.json);

    // 注册用户
    const mk = async (nick, phone) => {
      const rr = await req('POST', '/api/register', { nickname: nick, phone, password: 'abc123' , email: 'bk' + String(phone).slice(-8) + '@test.local'});
      return rr.json;
    };
    const uA = await mk('报表甲', '13900000001');
    const uB = await mk('报表乙', '13900000002');
    ok('注册 2 名线上用户', !!(uA && uA.user && uA.user.id) && !!(uB && uB.user && uB.user.id), { a: uA && uA.user && uA.user.id, b: uB && uB.user && uB.user.id });

    // 充值 + 发门票 + 发月票 → 产生多种流水
    const reA = await req('POST', '/api/admin/recharge', { userId: uA.user.id, amount: 500, note: '测试充值' }, token);
    const tiA = await req('POST', '/api/admin/issue-ticket', { userId: uA.user.id, count: 3, note: '测试发票' }, token);
    const moB = await req('POST', '/api/admin/issue-ticket', { userId: uB.user.id, kind: 'monthly', count: 2, note: '测试月票' }, token);
    ok('充值/发门票/发月票 成功', reA.status === 200 && tiA.status === 200 && moB.status === 200, { re: reA.status, ti: tiA.status, mo: moB.status });

    // 全局流水（超管）
  const g = await req('GET', '/api/admin/global-transactions', null, token);
  const types = new Set((g.json && g.json.rows || []).map(x => x.type));
  ok('全局流水聚合（含 recharge/ticket_issue/monthly_ticket_issue）', g.status === 200 && g.json.total >= 3
    && types.has('recharge') && types.has('ticket_issue') && types.has('monthly_ticket_issue'),
    { total: g.json && g.json.total, types: [...types] });
  ok('流水记录操作人（哪个管理员给哪个用户充值/发券）', (g.json && g.json.rows || []).some(r => r.operator === 'root'),
    { ops: [...new Set((g.json && g.json.rows || []).map(r => r.operator))].slice(0, 5) });
    const gNo = await req('GET', '/api/admin/global-transactions', null, '');
    ok('全局流水未登录被拒', gNo.status === 401 || gNo.status === 403);

    const nowIso = new Date().toISOString();
    const lsync = await req('POST', '/api/admin/local-flow-sync', {
      members: [{ id: 'id_local1', name: '本地流水员', phone: '13900000999' }],
      transactions: [
        { id: 'lt1', memberId: 'id_local1', type: 'ticket_award', ticketCount: 2, amount: 0, desc: '测试本地奖励(第1名)', createdAt: nowIso },
        { id: 'lt2', memberId: 'id_local1', type: 'ticket_award', ticketCount: 1, amount: 0, desc: '测试本地奖励(第2名)', createdAt: nowIso },
      ],
    }, token);
    ok('本地会员流水镜像同步成功', lsync.status === 200 && lsync.json.transactions === 2, lsync.json);
    const g2 = await req('GET', '/api/admin/global-transactions', null, token);
    const lr = (g2.json && g2.json.rows || []).filter(r => r.source === 'local' || r.account === '本地流水员');
    ok('全局流水已含本地会员（亚军/季军等名次奖励流水）', lr.length >= 2 && lr[0].typeLabel === '奖励门票',
      { localRows: lr.length, first: lr[0] });
    const ex2 = await req('GET', '/api/admin/transactions-export', null, token);
    ok('流水报表导出合并本地会员', ex2.status === 200 && (ex2.json.rows || []).some(r => r.nickname === '本地流水员'),
      ex2.json && ex2.json.count);

    // 立即生成报表（csv + html）
    const rp = await req('POST', '/api/admin/report-now', {}, token);
    ok('立即导出报表成功（csv+html）', rp.status === 200 && rp.json.ok && rp.json.names && rp.json.names.csv && rp.json.names.html, rp.json);
    const filesR = await req('GET', '/api/admin/task-files?kind=report', null, token);
    ok('报表文件列表 ≥1', filesR.status === 200 && (filesR.json.files || []).length >= 1, filesR.json && filesR.json.files && filesR.json.files.length);
    const f0 = (filesR.json.files || []).find(f => String(f.name).endsWith('.csv')) || (filesR.json.files || [])[0];
    const dl = await req('GET', '/api/admin/task-file-download?kind=report&file=' + encodeURIComponent(f0.name), null, token);
    ok('报表文件可下载（CSV 含 BOM 与表头）', dl.status === 200 && dl.buf.length > 120
      && dl.buf.toString('utf8').startsWith('\ufeff') && dl.buf.toString('utf8').includes('类型'),
      { bytes: dl.buf && dl.buf.length, head: dl.buf && dl.buf.toString('utf8').slice(0, 40) });

    // 一键备份 + 恢复
    const bk = await req('POST', '/api/admin/backup-now', {}, token);
    ok('一键完整备份成功', bk.status === 200 && bk.json.ok && bk.json.name, bk.json);
    const filesB = await req('GET', '/api/admin/task-files?kind=backup', null, token);
    const bFile = (filesB.json.files || [])[0];
    const bDl = await req('GET', '/api/admin/task-file-download?kind=backup&file=' + encodeURIComponent(bFile.name), null, token);
    const payload = JSON.parse(bDl.buf.toString('utf8'));
    ok('备份文件为完整载荷（users≥2 / tournaments 数组 / admins）',
      Array.isArray(payload.users) && payload.users.length >= 2 && Array.isArray(payload.tournaments) && Array.isArray(payload.admins),
      { users: payload.users && payload.users.length, admins: payload.admins && payload.admins.length });
    const rs = await req('POST', '/api/admin/restore', { backup: payload }, token);
    ok('一键恢复导入成功', rs.status === 200 && rs.json.ok && rs.json.users >= 2, rs.json);
    // 恢复会清空管理员 token → 重新登录
    const relog = await req('POST', '/api/admin/login', { username: 'root', password: 'root123' });
    ok('恢复后管理员可重新登录', relog.status === 200 && !!relog.json.token, relog.json);

    // 报表配置保存
    const rc0 = await req('GET', '/api/admin/report-config', null, relog.json.token);
    ok('报表配置可读取', rc0.status === 200 && rc0.json.config && rc0.json.config.freq === 'daily', rc0.json);
    const rc1 = await req('POST', '/api/admin/report-config', { config: { freq: 'weekly', hour: 7, minute: 15, enabled: true } }, relog.json.token);
    ok('报表配置可保存（weekly 07:15）', rc1.status === 200 && rc1.json.config.freq === 'weekly' && rc1.json.config.hour === 7, rc1.json);
    const rc2 = await req('POST', '/api/admin/backup-config', { config: { freq: 'monthly', hour: 3, minute: 0, monthDay: 1, enabled: true, keep: 5 } }, relog.json.token);
    ok('备份配置可保存（每月 1 号 03:00，保留 5 份）', rc2.status === 200 && rc2.json.config.freq === 'monthly' && rc2.json.config.keep === 5, rc2.json);
  } catch (e) {
    ok('端到端无异常', false, e.message);
  } finally {
    try { child.kill(); } catch (e) {}
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (e) {}
  }

  console.log(`\n结果: ${pass} 通过, ${fail} 失败`);
  process.exit(fail ? 1 : 0);
}

run();
