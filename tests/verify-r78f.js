#!/usr/bin/env node
// r78f 回归：操作日志身份与来源口径
// ① 操作人不再出现「未登录」——登录进入后台即解析身份，并保留本机缓存兜底
// ② 日志来源口径统一：每行都标「本地数据 / 线上数据」（不再有的有、有的没有）
// ③ 操作日志不做条数截断（前端 localStorage 与服务端 operation_logs 均不再按固定条数裁剪）
const fs = require('fs');
const path = require('path');
const http = require('http');
const os = require('os');
const { spawn } = require('child_process');

const PORT = process.env.PORT || 19154;
const DATA_DIR = process.env.DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'poker-r78f-'));
const ROOT = path.join(__dirname, '..');
const ADMIN_JS = path.join(ROOT, 'js', 'admin.js');
const SERVER_JS = path.join(ROOT, 'server', 'sync-server.js');
const NODE = process.execPath;

function log(...a) { console.log('[r78f]', ...a); }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function req(method, pathname, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const opts = { hostname: '127.0.0.1', port: PORT, path: pathname, method, headers: { 'Content-Type': 'application/json', ...headers } };
    if (data) opts.headers['Content-Length'] = Buffer.byteLength(data);
    const r = http.request(opts, (res) => {
      let buf = '';
      res.on('data', c => buf += c);
      res.on('end', () => { let j; try { j = JSON.parse(buf); } catch (e) { j = buf; } resolve({ status: res.statusCode, body: j }); });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

function startServer() {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const proc = spawn(NODE, [SERVER_JS], { env: { ...process.env, DATA_DIR, PORT: String(PORT) }, cwd: ROOT, stdio: 'pipe' });
    let out = '', err = '';
    proc.stdout.on('data', d => out += d);
    proc.stderr.on('data', d => err += d);
    let ready = false;
    const timer = setInterval(async () => {
      try { const r = await req('GET', '/api/admin/status'); if (r.status === 200 && !ready) { ready = true; clearInterval(timer); resolve(proc); } } catch (e) {}
    }, 300);
    setTimeout(() => { clearInterval(timer); reject(new Error('server start timeout\n' + out + '\n' + err)); }, 15000);
  });
}

(async () => {
  let proc;
  try {
    // ---------- 静态检查 ----------
    const adm = fs.readFileSync(ADMIN_JS, 'utf8');
    const srv = fs.readFileSync(SERVER_JS, 'utf8');
    const must = (src, needle, label) => { if (src.indexOf(needle) === -1) throw new Error('缺少：' + label + '（' + needle + '）'); };

    must(adm, 'async function refreshMyAdminIdentity', '登录后台即解析管理员身份');
    must(adm, 'const ADMIN_USERNAME_KEY', '本机缓存管理员登录名');
    must(adm, 'function getCachedAdminUsername', '读取缓存登录名');
    must(adm, 'currentAdminUsername || getCachedAdminUsername()', 'logLocalOp 身份兜底链（不再直接落「未登录」）');
    must(adm, 'refreshMyAdminIdentity();', 'enterAdmin 内触发身份解析');
    must(adm, 'function enterAdmin() {', '进入后台入口存在');
    must(adm, 'function applyAdminIdentity', '统一落定身份的入口');
    must(adm, 'applyAdminIdentity(r);', '登录成功即落定身份（开赛/删除比赛前已有操作人）');
    must(adm, 'applyAdminIdentity(me);', '刷新页面校验通过即落定身份');
    log('✓ 身份解析与兜底：登录/校验即落定 + 本机缓存兜底');

    // 日志展示：合并为 6 列（时间/操作人/来源/操作/对象/详情），保留「本机」小标，来源列展示 IP + 访问方式
    must(adm, '<th>时间</th><th>操作人</th><th>来源</th><th>操作</th><th>对象</th><th>详情</th>', '操作日志表头合并为 6 列，更紧凑');
    must(adm, 'data-table oplog-table', '操作日志表格使用紧凑样式类');
    must(adm, 'oplog-role', '操作人列含角色小标');
    must(adm, 'oplog-src', '来源列含 IP / 访问方式 信息');
    must(adm, '>本机</span>', '本地来源仍显示「本机」小标');
    log('✓ 展示：合并为 6 列，保留「本机」小标，来源列显示 IP + 访问方式');

    // 历史「未登录」记录回填
    must(adm, "lg.adminUsername === '未登录'", '历史未登录记录一次性回填当前登录管理员');

    // 详情弹窗：点击「详情」打开完整审计信息（优化操作日志展示）
    must(adm, 'function openOpLogDetail', '操作日志详情弹窗函数存在');
    must(adm, 'let lastMergedLogs = [];', '合并日志缓存（按索引定位详情）');
    must(adm, 'onclick="openOpLogDetail(${i})"', '详情列点击触发弹窗');
    must(adm, 'class="oplog-detail-btn"', '详情列按钮样式类');
    must(adm, 'JSON.stringify(l.meta, null, 2)', '详情弹窗展示附加数据(meta)');
    must(adm, '用户代理 (UA)', '详情弹窗展示用户代理');
    log('✓ 详情弹窗：点击「详情」查看完整审计信息（含 UA / 附加数据）');

    // 条数不截断
    if (/localStorage\.setItem\(LOCAL_OPLOG_KEY, JSON\.stringify\(list\.slice\(0, 500\)\)\)/.test(adm)) {
      throw new Error('前端仍在按 500 条截断本机操作日志');
    }
    if (/operationLogs\s*=\s*operationLogs\.slice\(0, 2000\)/.test(srv)) {
      throw new Error('服务端仍在按 2000 条截断操作日志');
    }
    log('✓ 操作日志不做条数截断（前端 localStorage + 服务端 operation_logs）');

    // ---------- 动态检查 ----------
    proc = await startServer();
    let r = await req('POST', '/api/admin/setup', { username: 'admin', password: 'admin123', phone: '' });
    if (r.status !== 200) throw new Error('setup failed: ' + JSON.stringify(r.body));
    const token = r.body.token;
    const H = { 'x-admin-token': token };

    // 制造若干条服务端操作日志
    const before = (await req('GET', '/api/admin/operation-logs?page=1&pageSize=50', null, H)).body.total || 0;
    for (let i = 0; i < 3; i++) {
      r = await req('POST', '/api/admin/config', { clubName: '日志测试' + i }, H);
      if (r.status !== 200) throw new Error('config save failed: ' + JSON.stringify(r.body));
    }
    const after = (await req('GET', '/api/admin/operation-logs?page=1&pageSize=50', null, H)).body;
    if ((after.total || 0) <= before) throw new Error('服务端操作日志未增长：' + before + ' → ' + after.total);
    const first = (after.logs || [])[0];
    if (!first || !first.adminUsername) throw new Error('服务端日志缺少 adminUsername 字段');
    if (first.adminUsername === '未登录') throw new Error('服务端日志操作人不应为「未登录」');
    if (!('ip' in first)) throw new Error('服务端日志缺少 ip 字段（操作人 IP 未记录）');
    if (!('channel' in first)) throw new Error('服务端日志缺少 channel 字段（访问方式未记录）');
    log('✓ 服务端日志含真实操作人（' + first.adminUsername + '），且随操作增长（' + before + ' → ' + after.total + '），并记录 IP=' + (first.ip || '-') + ' / 访问方式=' + (first.channel || '-'));

    log('全部通过 ✅');
  } catch (e) {
    console.error('❌', e.message);
    process.exitCode = 1;
  } finally {
    if (proc) { proc.kill('SIGTERM'); await sleep(400); if (!proc.killed) proc.kill('SIGKILL'); }
  }
})();
