#!/usr/bin/env node
// r78c 回归：流水/日志保留与实时同步 + 选手管理操作常驻 + 赛事统计去 Rebuy/Addon + 档案资产补全
// ① local-flow-sync 后广播 local_flow_updated（跨端实时同步本地会员镜像）
// ② 新增 GET /api/admin/local-flow（其他管理端可拉取镜像）
// ③ 流水保留上限提升（服务端 USER_TX_LIMIT=2000；前端 localStorage 3000；明细 TX_DETAIL_LIMIT=2000）
// ④ 静态检查：操作日志按时间统一排序 / 会员空态紧凑 / Rebuy·Addon 常驻 / 赛事统计无 Rebuy·Addon 列 / 档案资产网格
const fs = require('fs');
const path = require('path');
const http = require('http');
const os = require('os');
const { spawn } = require('child_process');

const PORT = process.env.PORT || 19152;
const DATA_DIR = process.env.DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'poker-r78c-'));
const ROOT = path.join(__dirname, '..');
const SERVER_JS = path.join(ROOT, 'server', 'sync-server.js');
const ADMIN_JS = path.join(ROOT, 'js', 'admin.js');
const STORE_JS = path.join(ROOT, 'js', 'store.js');
const NODE = process.execPath;

function log(...args) { console.log('[r78c]', ...args); }
function fail(msg) { console.error('❌', msg); process.exitCode = 1; }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function req(method, pathname, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const opts = { hostname: '127.0.0.1', port: PORT, path: pathname, method, headers: { 'Content-Type': 'application/json', ...headers } };
    if (data) opts.headers['Content-Length'] = Buffer.byteLength(data);
    const r = http.request(opts, (res) => {
      let chunks = '';
      res.on('data', c => chunks += c);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(chunks) }); }
        catch (e) { resolve({ status: res.statusCode, body: chunks }); }
      });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

function startServer() {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const env = { ...process.env, DATA_DIR, PORT: String(PORT) };
    const proc = spawn(NODE, [SERVER_JS], { env, cwd: ROOT, stdio: 'pipe' });
    let stdout = '', stderr = '';
    proc.stdout.on('data', d => stdout += d);
    proc.stderr.on('data', d => stderr += d);
    let ready = false;
    const timer = setInterval(async () => {
      try {
        const r = await req('GET', '/api/admin/status');
        if (r.status === 200 && !ready) { ready = true; clearInterval(timer); resolve({ proc, stdout, stderr }); }
      } catch (e) {}
    }, 300);
    setTimeout(() => { clearInterval(timer); reject(new Error('server start timeout\n' + stdout + '\n' + stderr)); }, 15000);
  });
}

// 打开 WS 收集服务端广播消息
function openWS(collector) {
  return new Promise((resolve, reject) => {
    let WebSocket;
    try { WebSocket = require('ws'); } catch (e) { return resolve(null); } // 无 ws 模块则跳过广播观测
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}`);
    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
    ws.on('message', d => { try { collector.push(JSON.parse(d)); } catch (e) {} });
    setTimeout(() => resolve(ws), 3000);
  });
}

(async () => {
  let server, ws;
  try {
    server = await startServer();
    log('server up on', PORT);

    // 初始化超管
    let r = await req('POST', '/api/admin/setup', { username: 'admin', password: 'admin123', phone: '' });
    if (r.status !== 200) throw new Error('setup failed: ' + JSON.stringify(r.body));
    const token = r.body.token;
    const H = { 'x-admin-token': token };

    // ① local-flow-sync 广播 local_flow_updated -------
    const inbox = [];
    ws = await openWS(inbox);
    await sleep(300);

    const members = [{ id: 'id_test_a', name: '本地甲', nickname: '本地甲', balance: 100, tickets: 2, monthlyTickets: 0, championCards: 0, memberNo: 1 }];
    const txs = [{ id: 'tx_test_1', memberId: 'id_test_a', type: 'recharge', amount: 100, ticketCount: 0, points: 0, desc: '测试充值', createdAt: new Date().toISOString() }];
    r = await req('POST', '/api/admin/local-flow-sync', { members, transactions: txs, clientId: 'client_a' }, H);
    if (r.status !== 200 || !r.body.ok) throw new Error('local-flow-sync failed: ' + JSON.stringify(r.body));
    log('✓ POST /api/admin/local-flow-sync 成功');

    await sleep(400);
    const evt = inbox.find(m => m && m.type === 'local_flow_updated');
    if (ws) {
      if (!evt) throw new Error('未收到 local_flow_updated 广播');
      if (evt.origin !== 'client_a') throw new Error('local_flow_updated.origin 应为 client_a，got ' + evt.origin);
      log('✓ 收到 local_flow_updated 广播（origin 回传，供发起端去重）');
    } else {
      log('… 未加载 ws 模块，跳过广播观测');
    }

    // ② GET /api/admin/local-flow -------
    r = await req('GET', '/api/admin/local-flow', null, H);
    if (r.status !== 200 || !r.body.ok) throw new Error('GET local-flow failed: ' + JSON.stringify(r.body));
    if ((r.body.members || []).length !== 1) throw new Error('local-flow 镜像 members 应为 1，got ' + (r.body.members || []).length);
    if ((r.body.transactions || []).length !== 1) throw new Error('local-flow 镜像 transactions 应为 1');
    log('✓ GET /api/admin/local-flow 可拉取镜像（跨端同步）');
    r = await req('GET', '/api/admin/local-flow');
    if (r.status !== 401) throw new Error('未登录访问 local-flow 应 401，got ' + r.status);
    log('✓ GET /api/admin/local-flow 需登录');

    // ③ 全局流水接口仍可返回（rows 上限已提升） -------
    r = await req('GET', '/api/admin/global-transactions', null, H);
    if (r.status !== 200 || !r.body.ok) throw new Error('global-transactions failed: ' + JSON.stringify(r.body));
    if (!Array.isArray(r.body.rows)) throw new Error('global-transactions 缺 rows');
    log('✓ /api/admin/global-transactions 正常返回 rows=' + r.body.rows.length);

    // ④ 静态检查 -------
    const srv = fs.readFileSync(SERVER_JS, 'utf8');
    const adm = fs.readFileSync(ADMIN_JS, 'utf8');
    const sto = fs.readFileSync(STORE_JS, 'utf8');
    const must = (src, needle, label) => { if (src.indexOf(needle) === -1) throw new Error('缺少：' + label + '（' + needle + '）'); };

    // 服务端：流水不做条数截断 + 余额快照 + 广播 + 拉取端点
    must(srv, "type: 'local_flow_updated'", 'local-flow-sync 广播');
    must(srv, 'pathname === \'/api/admin/local-flow\'', '本地镜像 GET 端点');
    must(srv, 'balanceAfter: assetsAfter.balance', '流水记录交易后余额快照');
    if (/\(?\s*user\.transactions\s*(?:\|\|\s*\[\])?\s*\)?\.slice\(\s*0\s*,/.test(srv)) throw new Error('服务端仍在截断用户流水（应全部保留）');
    // 「返回全部」的语义未变：仍是该用户的全量流水（零截断）；店长身份另按本店过滤（门店行权限），超管不经过滤。
    must(srv, 'const list = txScope', '会员流水接口按身份取数（店长限本店、其余返回全部）');
    if (!/transactions: list,/.test(srv)) throw new Error('会员流水接口未返回全量列表（应为 transactions: list）');
    // 网页选手端「我的流水」同样不得截断
    const playerJs = fs.readFileSync(path.join(ROOT, 'js', 'player.js'), 'utf8');
    if (/\(user\.transactions \|\| \[\]\)\.slice\(\s*0\s*,/.test(playerJs)) throw new Error('网页端仍在截断「我的流水」（应全部展示）');
    log('✓ 服务端：流水不截断 + 余额快照 + 广播 + 拉取端点');

    // 前端 store：流水不截断 + 本地快照
    must(sto, 'balanceAfter: assetsAfter ? assetsAfter.balance : null', '本地流水记录交易后余额快照');
    if (/JSON\.stringify\(list\.slice\(0, (?:500|3000)\)\)/.test(sto)) throw new Error('前端仍在按固定条数截断流水');
    log('✓ 前端 store：流水不按条数截断 + 余额快照');

    // 前端 admin：实时同步 + 保序 + 余额列 + 常驻操作 + 昵称可点 + 资产网格
    must(adm, 'function scheduleFlowRefresh', '广播触发的实时刷新');
    must(adm, 'async function pullLocalFlowFromServer', '跨端拉取本地镜像');
    must(adm, 'const ADMIN_CLIENT_ID', '发起端标识（防回环）');
    must(adm, "msg.type === 'local_flow_updated'", '监听 local_flow_updated');
    must(adm, 'function shouldPushLocalFlow(memberCount, txCount, everSynced, dirty)', '推送/拉取判定抽为纯函数（可单测）');
    must(adm, 'if (!shouldPushLocalFlow(members.length, txs.length, everSynced, isLocalFlowDirty()))', '空数据保护只对新设备生效（本机删空必须推空，否则删除被服务器旧镜像复活）');
    must(adm, "const LOCAL_FLOW_SYNCED_KEY = 'poker_local_flow_synced'", '「本机曾推送成功」标记');
    must(adm, "const LOCAL_FLOW_DIRTY_KEY = 'poker_local_flow_dirty'", '未推送改动标记（跨刷新补推）');
    must(adm, 'if (isLocalFlowDirty()) { await syncLocalFlowToServer(); return; }', '未推送改动优先推送，不被拉取合并覆盖');
    must(adm, 'function txBalanceAfterCell', '明细「变动后余额」列');
    must(adm, '变动后余额', '明细表头含变动后余额');
    must(adm, '.sort((a, b) => toTs(b.ts) - toTs(a.ts))', '操作日志按时间统一排序');
    must(adm, "items.push({ label: 'Rebuy', cls: 'btn-warning'", '选手管理 Rebuy 常驻');
    must(adm, "items.push({ label: 'Addon', cls: 'btn-primary'", '选手管理 Addon 常驻');
    must(adm, 'const rbCheck = Store.canRebuy(t, player);', 'Rebuy 预校验并提示原因');
    must(adm, 'function openPlayerRosterProfile', '选手管理昵称可点击查看档案');
    must(adm, 'class="roster-name-link"', '昵称列挂载档案入口');
    must(adm, 'class="pp-assets"', '选手档案资产网格');
    must(adm, "assetCell('邀请函'", '档案资产含邀请函');
    if (adm.indexOf("if (Store.canRebuy(t, p).ok) items.push") !== -1) throw new Error('选手管理 Rebuy 仍为条件显示（应常驻）');
    if (adm.indexOf("if (Store.canAddon(t, p).ok) items.push") !== -1) throw new Error('选手管理 Addon 仍为条件显示（应常驻）');
    if (adm.indexOf('TX_DETAIL_LIMIT') !== -1) throw new Error('明细仍存在条数上限常量（应全量展示）');
    log('✓ 前端 admin：实时同步 / 保序 / 余额列 / 常驻操作 / 昵称可点 / 资产网格 齐备');

    // 选手端排名：段位内联在昵称后、不再展示编号
    const ply = fs.readFileSync(path.join(ROOT, 'js', 'player.js'), 'utf8');
    must(ply, 'class="rank-tier"', '排名段位内联在昵称后');
    const rankRows = ply.slice(ply.indexOf('async function renderRanking()'), ply.indexOf('async function renderRanking()') + 4200);
    if (rankRows.indexOf('rank-no') !== -1) throw new Error('选手端排名仍展示编号（应移除，改由档案页展示）');
    log('✓ 选手端排名：段位跟在昵称后，编号不再展示');

    // 赛事统计：career 表头不得再有 Rebuy / Addon 列
    const careerHead = adm.slice(adm.indexOf('<table class="data-table sticky-first" id="careerTable">'), adm.indexOf('id="careerTable">') + 1600);
    if (/<th class="t-num">Rebuy<\/th>/.test(careerHead) || /<th class="t-num">Addon<\/th>/.test(careerHead)) {
      throw new Error('选手战绩排行仍存在 Rebuy/Addon 统计列');
    }
    if (adm.indexOf("['累计Rebuy'") !== -1 || adm.indexOf("['累计Addon'") !== -1) throw new Error('赛事统计仍保留 累计Rebuy/Addon 汇总');
    log('✓ 赛事统计：已移除 Rebuy/Addon 统计列与汇总，默认按冠军次数排名');

    log('全部通过 ✅');
  } catch (e) {
    fail(e.message);
    console.error(e.stack);
  } finally {
    try { if (ws) ws.close(); } catch (e) {}
    if (server && server.proc) {
      server.proc.kill('SIGTERM');
      await sleep(500);
      if (!server.proc.killed) server.proc.kill('SIGKILL');
    }
  }
})();
