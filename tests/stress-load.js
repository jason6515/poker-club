/**
 * 压力测试：百 / 千 / 万级数据 + 高并发读取
 *  1) 在临时目录预置大数据集（users / tournaments / tournament_history）
 *  2) 启动服务端
 *  3) 多并发压测读接口（榜单 / 赛事 / 配置 / 风采）
 *  4) 输出成功率与 p50/p95/p99 延迟；出现非 200 或异常请求即判失败
 *
 * 用法: node tests/stress-load.js [users] [tournaments] [concurrency] [durationSec] [port]
 *   例: node tests/stress-load.js 1000 100 200 15 19301
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const USERS = Number(process.argv[2] || 1000);
const TOURNS = Number(process.argv[3] || 100);
const CONC = Number(process.argv[4] || 200);
const DURATION = Number(process.argv[5] || 15);
const THINK = Number(process.env.STRESS_THINK || 0);
const PORT = Number(process.argv[6] || 19301);
const BASE = `http://127.0.0.1:${PORT}`;
const HIST_PER_USER = Number(process.env.STRESS_HIST) || Math.max(8, Math.min(60, Math.round(TOURNS / 2)));

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-stress-'));
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function seed() {
  const now = Date.now();
  const users = [];
  for (let i = 0; i < USERS; i++) {
    const uid = 'u_' + String(i).padStart(5, '0');
    const history = [];
    for (let k = 0; k < HIST_PER_USER; k++) {
      const pos = 1 + ((i + k) % 9);
      history.push({
        tournamentId: 't_' + String((i + k) % TOURNS).padStart(4, '0'),
        tournamentName: '压力测试赛 ' + ((i + k) % TOURNS),
        date: '2026-' + String(1 + (k % 9)).padStart(2, '0') + '-' + String(1 + (k % 28)).padStart(2, '0'),
        position: pos,
        cashed: pos <= 3,
        points: 10 + ((i + k) % 60),
        ticketsAwarded: pos === 1 ? 2 : 0,
        monthlyAwarded: pos === 1 ? 3 : 0,
        rebuyCount: 0,
        addonCount: 0,
      });
    }
    users.push({
      id: uid,
      nickname: '压测选手' + i,
      username: 'stress' + i,
      phone: '138' + String(10000000 + i).slice(0, 8),
      passwordHash: 'x',
      memberNo: i + 1,
      balance: 100,
      tickets: 5,
      monthlyTickets: 1,
      championCards: 0,
      weekTicket: 0,
      invitations: [],
      transactions: [],
      history,
      createdAt: new Date(now - 86400000 * 30).toISOString(),
    });
  }
  const tournaments = [];
  for (let j = 0; j < TOURNS; j++) {
    const players = [];
    for (let s = 0; s < 60; s++) {
      const uidx = (j * 60 + s) % USERS;
      players.push({
        id: 'p_' + j + '_' + s, name: '压测选手' + uidx, memberId: 'u_' + String(uidx).padStart(5, '0'),
        tableNo: 1 + Math.floor(s / 9), seatNo: 1 + (s % 9), stack: 1000, status: 'eliminated',
        finishPosition: s + 1, rebuyCount: 0, addonCount: 0, registeredAt: new Date(now).toISOString(),
      });
    }
    tournaments.push({
      id: 't_' + String(j).padStart(4, '0'), name: '压力测试赛 ' + j, type: 'daily',
      status: 'finished', tableSize: 9, startingStack: 20000, entryTickets: 1,
      payoutPlaces: 9, players, startTime: new Date(now - 86400000).toISOString(),
      finishedAt: new Date(now - 3600000).toISOString(), storeId: 'store_main',
    });
  }
  fs.writeFileSync(path.join(DATA_DIR, 'users.json'), JSON.stringify(users));
  fs.writeFileSync(path.join(DATA_DIR, 'tournaments.json'), JSON.stringify(tournaments));
  fs.writeFileSync(path.join(DATA_DIR, 'tournament_history.json'), JSON.stringify({}));
}

function pct(arr, p) {
  if (!arr.length) return 0;
  const a = arr.slice().sort((x, y) => x - y);
  return a[Math.min(a.length - 1, Math.floor(a.length * p))];
}

(async () => {
  console.log(`[压测] 数据规模：${USERS} 用户 · ${TOURNS} 场赛事 · 每人 ${HIST_PER_USER} 条战绩`);
  const t0 = Date.now();
  seed();
  console.log(`[压测] 造数完成 ${Date.now() - t0}ms`);

  const srv = spawn(process.execPath, ['server/sync-server.js'], {
    cwd: path.resolve(__dirname, '..'),
    env: { ...process.env, DATA_DIR, PORT: String(PORT), POKER_API_KEY_DISABLED: '1', POKER_CONFIG_AUTH_DISABLED: '1' },
    stdio: 'ignore',
  });

  const ready0 = Date.now();
  let ready = false;
  for (let i = 0; i < 240; i++) {
    try { const r = await fetch(BASE + '/api/config'); if (r.ok) { ready = true; break; } } catch (e) {}
    await sleep(250);
  }
  console.log(`[压测] 服务就绪 ${Date.now() - ready0}ms ok=${ready}`);
  if (!ready) { srv.kill(); console.log('服务未就绪，终止'); process.exitCode = 1; return; }

  const LIGHT = process.env.STRESS_LIGHT === '1';
  const ENDPOINTS = LIGHT ? ['/api/config', '/api/showcase'] : ['/api/rankings', '/api/rankings?board=winrate', '/api/tournaments', '/api/config', '/api/showcase'];
  const state = { ok: 0, bad: 0, err: 0, lat: [], badCodes: {} };
  const stopAt = Date.now() + DURATION * 1000;
  let seq = 0;

  async function worker() {
    while (Date.now() < stopAt) {
      const url = ENDPOINTS[(seq++) % ENDPOINTS.length];
      const s = process.hrtime.bigint();
      try {
        const res = await fetch(BASE + url);
        await res.arrayBuffer();
        const ms = Number(process.hrtime.bigint() - s) / 1e6;
        state.lat.push(ms);
        if (res.status === 200) state.ok++;
        else { state.bad++; state.badCodes[res.status] = (state.badCodes[res.status] || 0) + 1; }
      } catch (e) {
        state.err++;
        state.badCodes['EXC'] = (state.badCodes['EXC'] || 0) + 1;
      }
      if (THINK > 0) await sleep(THINK);
    }
  }

  const tStart = Date.now();
  await Promise.all(Array.from({ length: CONC }, () => worker()));
  const elapsed = (Date.now() - tStart) / 1000;

  const total = state.ok + state.bad + state.err;
  const rps = (total / elapsed).toFixed(1);
  console.log(`\n[结果] 并发 ${CONC} · 时长 ${elapsed.toFixed(1)}s · 总请求 ${total} · RPS ${rps}`);
  console.log(`[结果] 成功 ${state.ok} · 非200 ${state.bad} · 异常 ${state.err}`);
  console.log(`[结果] 延迟 p50=${pct(state.lat, 0.5).toFixed(1)}ms p95=${pct(state.lat, 0.95).toFixed(1)}ms p99=${pct(state.lat, 0.99).toFixed(1)}ms max=${Math.max(0, ...state.lat).toFixed(1)}ms`);
  if (Object.keys(state.badCodes).length) console.log(`[结果] 失败码分布 ${JSON.stringify(state.badCodes)}`);

  srv.kill();
  await sleep(300);
  const pass = state.bad === 0 && state.err === 0 && state.ok > 0;
  console.log(pass ? '\n[判定] 通过：无失败请求' : '\n[判定] 失败：存在失败请求');
  process.exitCode = pass ? 0 : 1;
  try { fs.rmSync(DATA_DIR, { recursive: true, force: true }); } catch (e) {}
})();
