/**
 * 俱乐部赛事 - 综合服务器
 * =======================================
 * 一、HTTP 服务（默认端口 9090）
 *   1. 静态文件：直接托管项目根目录（管理后台 / 大屏 / 选手端均可通过浏览器访问）
 *   2. REST API：
 *      - 账号体系：注册 / 登录 / 我的信息
 *      - 自助报名：比赛列表 / 报名 / 退赛 / 重买入 / 附加买入
 *      - 管理操作：用户列表 / 充值 / 发门票 / 用户流水
 *      - 扫码登录：创建会话 / 查询状态 / 手机确认
 * 二、WebSocket 服务
 *   1. 多设备数据广播（管理端 / 大屏端 / 选手端实时同步）
 *   2. 比赛数据镜像（选手端报名时校验与自动入座的依据）
 *   3. 扫码登录结果推送
 *
 * 数据存储（server/data/）：
 *   users.json       - 注册用户账号（含余额/门票/流水，密码加盐哈希存储）
 *   tournaments.json - 比赛数据镜像（随管理端广播实时更新）
 *
 * 使用方法：
 *   node server/sync-server.js          （或 npm start）
 *   选手端(域名入口): http://本机IP:9090/          （未登录进登录页 / 已登录进用户中心）
 *   管理后台(固定入口): http://本机IP:9090/admin      （登录页 /admin/login）
 *   大屏:     http://本机IP:9090/screen.html
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const zlib = require('zlib');
const { exec } = require('child_process');
const WebSocket = require('ws');
const { AsyncLocalStorage } = require('async_hooks');
const reportTools = require('./report-tools');
// 盲注结构库（与前端 js/blinds.js 同源、保持同步；pkg 对同目录相对 require 最稳定，故放 server/ 副本）
let blindLib = null;
try { blindLib = require('./blind-structures.js'); } catch (e) {
  try { blindLib = require('../js/blinds.js'); } catch (e2) { console.error('[!] 盲注结构库加载失败:', e2 && e2.message); }
}
let nodemailer = null;
try { nodemailer = require('nodemailer'); } catch (e) { console.error('[!] nodemailer 加载失败，邮件功能不可用:', e.message); }
let httpsMod = null;
try { httpsMod = require('https'); } catch (e) { /* Node 内置，理论上不会失败 */ }

// 服务端口：环境变量 PORT 优先（测试 / 部署脚本显式指定）；
// 否则用后台「系统设置 → 服务端口」里保存的 httpPort；两者都没有 → 默认 80（无需带端口号访问）
let BASE_PORT = parseInt(process.env.PORT, 10) || 0;
let PORT = BASE_PORT; // 端口被占用时自动递增重试（EADDRINUSE），最终值以实际监听为准
// 静态服务根目录：默认取 server/ 的上级（源码模式）。pkg 打包为 exe 后 __dirname 失效，
// 需回退到真正含前端资源（index.html/js/screen.js 等）的目录，否则页面会 404。
function resolveWebRoot() {
  // 若 launcher/测试显式指定了 WEB_ROOT，直接采用（最可靠）
  if (process.env.WEB_ROOT) {
    return path.resolve(process.env.WEB_ROOT);
  }
  // 源码模式：server/ 的上级即为项目根
  return path.resolve(__dirname, '..');
}
const ROOT = resolveWebRoot();
// 数据目录支持通过环境变量覆盖（自动化测试使用独立目录，避免污染正式数据）
const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(__dirname, 'data');

// ===== 控制台日志落盘 =====
// 目的：exe 以无窗口/后台方式运行时（托盘宿主、开机自启），用户看不到控制台，
// 排障无门。把 console.log/warn/error 同步 tee 一份到 DATA_DIR/logs/server-YYYYMMDD.log，
// 按天滚动，保留最近 30 天。控制台输出保持原样（前台运行体验不变）。
const LOG_DIR = path.join(DATA_DIR, 'logs');
const LOG_KEEP_DAYS = 30;
let __logDay = '';
let __logCleanedDay = '';
function __logFilePath(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return path.join(LOG_DIR, 'server-' + y + m + day + '.log');
}
function __pad(n) { return String(n).padStart(2, '0'); }
function __formatLogArgs(args) {
  return Array.prototype.map.call(args, (a) => {
    if (a instanceof Error) return (a.stack || a.message);
    if (typeof a === 'object' && a !== null) {
      try { return JSON.stringify(a); } catch (e) { return String(a); }
    }
    return String(a);
  }).join(' ');
}
function __writeLogFile(level, args) {
  if (process.env.POKER_DISABLE_FILE_LOG === '1') return;
  try {
    const now = new Date();
    const day = __logFilePath(now).slice(-13, -4); // server-YYYYMMDD.log 的日期段
    if (day !== __logDay) {
      __logDay = day;
      // 每天首个写入时顺带清理过期日志（静默失败不影响服务）
      if (__logCleanedDay !== day) {
        __logCleanedDay = day;
        try {
          const cutoff = Date.now() - LOG_KEEP_DAYS * 86400000;
          for (const f of fs.readdirSync(LOG_DIR)) {
            const m = /^server-\d{8}\.log$/.exec(f);
            if (!m) continue;
            const p = path.join(LOG_DIR, f);
            try { if (fs.statSync(p).mtimeMs < cutoff) fs.rmSync(p); } catch (e) { /* 单文件失败忽略 */ }
          }
        } catch (e) { /* ignore */ }
      }
    }
    const line = '[' + now.getFullYear() + '-' + __pad(now.getMonth() + 1) + '-' + __pad(now.getDate()) +
      ' ' + __pad(now.getHours()) + ':' + __pad(now.getMinutes()) + ':' + __pad(now.getSeconds()) +
      '] [' + level + '] ' + __formatLogArgs(args) + '\n';
    const _logPath = __logFilePath(now);
    // 同步落盘（与上方设计注释「同步 tee」一致）：fs.appendFile 为并发异步调用，
    // 同一文件多路 open 在 Windows 下偶发 EBUSY 会整行丢失——启动横幅正是同一 tick
    // 连打十几条 console.log，异步写最易丢内容。日志量低，同步写开销可忽略。
    fs.appendFileSync(_logPath, line);
  } catch (e) { /* 日志失败绝不影响服务 */ }
}
(function installConsoleTee() {
  try { fs.mkdirSync(LOG_DIR, { recursive: true }); } catch (e) { return; }
  const origLog = console.log.bind(console);
  const origWarn = console.warn.bind(console);
  const origError = console.error.bind(console);
  console.log = function () { origLog.apply(null, arguments); __writeLogFile('INFO', arguments); };
  console.warn = function () { origWarn.apply(null, arguments); __writeLogFile('WARN', arguments); };
  console.error = function () { origError.apply(null, arguments); __writeLogFile('ERROR', arguments); };
})();

const USERS_FILE = path.join(DATA_DIR, 'users.json');
const TOURNAMENTS_FILE = path.join(DATA_DIR, 'tournaments.json');
const ADMIN_FILE = path.join(DATA_DIR, 'admin.json');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const OPERATION_LOG_FILE = path.join(DATA_DIR, 'operation_logs.json');
const TOURNAMENT_HISTORY_FILE = path.join(DATA_DIR, 'tournament_history.json');
const LOCAL_FLOW_FILE = path.join(DATA_DIR, 'member_flows.json');
const STORES_FILE = path.join(DATA_DIR, 'stores.json');
// 资产变动流水（统一台账）：门店资产 + 全局资产同一张流水，只插入、不修改、不删除，对账唯一依据
const ASSET_RECORD_FILE = path.join(DATA_DIR, 'asset_records.json');
// 选手风采（相册式展示）：后台开关 + 选手卡片（照片/标签/名称/口号/夺冠赛事），由后台整表同步
const SHOWCASE_FILE = path.join(DATA_DIR, 'showcase.json');
// 主店 ID：单店部署即默认唯一门店；多实例部署可用 POKER_STORE_ID 绑定本实例所属门店
const MAIN_STORE_ID = process.env.POKER_STORE_ID || 'store_main';

// 每桌人数：上限 10（与前端 MAX_TABLE_SIZE 一致）；默认 9（与前端 DEFAULT_TABLE_SIZE 一致）
const MAX_TABLE_SIZE = 10;
const DEFAULT_TABLE_SIZE = 9;

// 服务器级配置：门票价格 ¥/张（管理端保存设置时同步；选手余额按此兑换门票）
let serverConfig = loadJSON(CONFIG_FILE, { ticketPrice: 100, tagPresets: [] });
// 赛事标签内置预设（后台「赛事标签」编辑器可直接点选，新建赛事无需重复输入）
if (!Array.isArray(serverConfig.tagPresets)) serverConfig.tagPresets = [];
// 免票白名单镜像（与管理端同步）：{ id, name, memberId, memberSource, playerName, phone, startDate, endDate, note, types }
// types = 可免报名门票的赛事类型；空/缺省按旧数据兼容为全部可免类型（冠军赛/月赛/邀请赛永远除外）
if (!Array.isArray(serverConfig.whitelist)) serverConfig.whitelist = [];
// 三类硬门槛赛事：冠军卡 / 月票 / 邀请函，免票白名单永不能豁免
const WHITELIST_SPECIAL_TYPES = ['monthly', 'champion', 'invitational'];
if (!serverConfig.reportTask || typeof serverConfig.reportTask !== 'object') {
  serverConfig.reportTask = { enabled: false, freq: 'daily', hour: 23, minute: 30, weekDay: 1, monthDay: 1, month: 1, everyDays: 7, outDir: '', lastRunAt: null, lastFrom: null, emailEnabled: false, emailTo: '' };
}
if (!serverConfig.backupTask || typeof serverConfig.backupTask !== 'object') {
  serverConfig.backupTask = { enabled: false, freq: 'daily', hour: 23, minute: 0, weekDay: 1, monthDay: 1, month: 1, everyDays: 7, outDir: '', keep: 20, lastRunAt: null };
}
if (!Array.isArray(serverConfig.customReports)) serverConfig.customReports = [];

// ─── 服务端口（后台「系统设置 → 服务端口」可改；改后需重启生效） ───
if (!Number.isFinite(parseInt(serverConfig.httpPort, 10))) serverConfig.httpPort = 80;
// 可选 HTTPS（443）：配置证书 / 私钥路径并开启后才监听；不配证书时仅 HTTP
if (!serverConfig.https || typeof serverConfig.https !== 'object') {
  serverConfig.https = { enabled: false, port: 443, certPath: '', keyPath: '' };
} else {
  if (!Number.isFinite(parseInt(serverConfig.https.port, 10))) serverConfig.https.port = 443;
  if (typeof serverConfig.https.certPath !== 'string') serverConfig.https.certPath = '';
  if (typeof serverConfig.https.keyPath !== 'string') serverConfig.https.keyPath = '';
  if (typeof serverConfig.https.enabled !== 'boolean') serverConfig.https.enabled = false;
}
// 环境变量未显式指定端口时，采用后台配置（默认 80）
if (!process.env.PORT) {
  const _cfgPort = parseInt(serverConfig.httpPort, 10);
  if (Number.isFinite(_cfgPort) && _cfgPort >= 1 && _cfgPort <= 65535) { BASE_PORT = _cfgPort; PORT = _cfgPort; }
  else { BASE_PORT = 80; PORT = 80; }
}

// ─── 每个榜单的「段位说明 / 榜单口径」 ───
// boardGuides[boardId] = { intro: string, tiers: [{ icon, name, min, color, desc }] }
// 未配置 → 按榜单类型推导内置默认（见 defaultBoardGuide）；自定义积分榜（独立榜单）可完全自定义称号与门槛。
if (!serverConfig.boardGuides || typeof serverConfig.boardGuides !== 'object' || Array.isArray(serverConfig.boardGuides)) {
  serverConfig.boardGuides = {};
}

// ─── 防刷分（反作弊）配置 ───
// 只拦截「奖励积分」（内置积分 + 自定义积分 / 独立榜单），门票 / 月票 / 冠军卡等实物奖励照发
// （避免误伤正常发奖）。全部规则总开关由管理后台控制。
if (!serverConfig.antiFarm || typeof serverConfig.antiFarm !== 'object') {
  serverConfig.antiFarm = {};
}
(function initAntiFarm() {
  const a = serverConfig.antiFarm;
  if (typeof a.enabled !== 'boolean') a.enabled = false;
  // 同一时间窗内「并发参赛」上限：窗口内超过该场次数的比赛不再计入积分（0 = 不检查）
  if (!Number.isFinite(a.windowMinutes)) a.windowMinutes = 30;
  if (!Number.isFinite(a.maxConcurrent)) a.maxConcurrent = 2;
  // 单场时长下限（分钟）：过快的比赛不计积分（0 = 不检查）
  if (!Number.isFinite(a.minDurationMinutes)) a.minDurationMinutes = 10;
  // 单场最低参赛人数：人太少不计积分（0 = 不检查）
  if (!Number.isFinite(a.minPlayers)) a.minPlayers = 3;
  // 每 24 小时最多计入积分的夺冠次数（0 = 不限制）
  if (!Number.isFinite(a.maxWinsPerDay)) a.maxWinsPerDay = 0;
  a.windowMinutes = Math.max(0, Math.min(1440, Math.round(a.windowMinutes)));
  a.maxConcurrent = Math.max(0, Math.min(100, Math.round(a.maxConcurrent)));
  a.minDurationMinutes = Math.max(0, Math.min(1440, Math.round(a.minDurationMinutes)));
  a.minPlayers = Math.max(0, Math.min(100, Math.round(a.minPlayers)));
  a.maxWinsPerDay = Math.max(0, Math.min(100, Math.round(a.maxWinsPerDay)));
})();
const ANTI_FARM_DEFAULT = () => ({ enabled: false, windowMinutes: 30, maxConcurrent: 2, minDurationMinutes: 10, minPlayers: 3, maxWinsPerDay: 0 });

// 防刷分判定：在「结算落账前」调用，返回 { blocked, reasons[] }
//  · 并发参赛：本场结束时间前后 windowMinutes 内，该选手还有其他已结算比赛，且总数 > maxConcurrent
//  · 时长过短：本场时长（开赛 → 结束）< minDurationMinutes
//  · 人数过少：本场参赛人数 < minPlayers
//  · 夺冠上限：24 小时内已计入积分的冠军次数 >= maxWinsPerDay（仅对冠军名次生效）
function antiFarmCheck(user, t, players, position) {
  const a = serverConfig.antiFarm || ANTI_FARM_DEFAULT();
  if (!a.enabled) return { blocked: false, reasons: [] };
  const reasons = [];
  const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  // 1) 时长过短
  if (a.minDurationMinutes > 0) {
    const startMs = new Date(t.startedAt || t.startTime || t.createdAt || '').getTime();
    const endMs = new Date(t.finishedAt || '').getTime();
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && startMs > 0 && endMs > 0) {
      const mins = (endMs - startMs) / 60000;
      if (mins >= 0 && mins < a.minDurationMinutes) {
        reasons.push(`单场时长仅 ${Math.round(mins * 10) / 10} 分钟（低于 ${a.minDurationMinutes} 分钟）`);
      }
    }
  }
  // 2) 人数过少
  if (a.minPlayers > 0 && (players || []).length < a.minPlayers) {
    reasons.push(`本场仅 ${(players || []).length} 人参赛（低于 ${a.minPlayers} 人）`);
  }
  // 3) 同一时间窗内并发参赛过多
  if (a.maxConcurrent > 0 && a.windowMinutes > 0) {
    const endMs = new Date(t.finishedAt || '').getTime();
    if (Number.isFinite(endMs) && endMs > 0) {
      const win = a.windowMinutes * 60000;
      const near = (user.history || []).filter(h => {
        if (!h || h.tournamentId === t.id) return false;
        const hm = new Date(h.finishedAt || h.date || '').getTime();
        return Number.isFinite(hm) && Math.abs(hm - endMs) <= win;
      });
      // 窗口内「其他场次」已达上限 → 本场是超出的那一场（第 maxConcurrent+1 场）
      if (near.length >= a.maxConcurrent) {
        reasons.push(`${a.windowMinutes} 分钟内同时参加了 ${near.length + 1} 场比赛（超过 ${a.maxConcurrent} 场，本场不计积分）`);
      }
    }
  }
  // 4) 24 小时内夺冠次数上限（只对冠军名次生效）
  if (a.maxWinsPerDay > 0 && position === 1) {
    const endMs = new Date(t.finishedAt || '').getTime();
    if (Number.isFinite(endMs) && endMs > 0) {
      const wins = (user.history || []).filter(h => {
        if (!h || h.position !== 1) return false;
        const hm = new Date(h.finishedAt || h.date || '').getTime();
        return Number.isFinite(hm) && Math.abs(hm - endMs) <= 24 * 3600 * 1000;
      }).length;
      if (wins >= a.maxWinsPerDay) {
        reasons.push(`24 小时内已夺冠 ${wins} 次（达到上限 ${a.maxWinsPerDay} 次）`);
      }
    }
  }
  return { blocked: reasons.length > 0, reasons };
}

if (!serverConfig.email || typeof serverConfig.email !== 'object') {
  serverConfig.email = { enabled: false, host: '', port: 465, secure: true, user: '', pass: '', from: '' };
}
if (serverConfig.reportTask && typeof serverConfig.reportTask === 'object') {
  if (typeof serverConfig.reportTask.emailEnabled !== 'boolean') serverConfig.reportTask.emailEnabled = false;
  if (typeof serverConfig.reportTask.emailTo !== 'string') serverConfig.reportTask.emailTo = '';
}
if (!serverConfig.notifyTask || typeof serverConfig.notifyTask !== 'object') {
  serverConfig.notifyTask = { enabled: false, freq: 'weekly', hour: 9, minute: 0, weekDay: 1, monthDay: 1, month: 1, everyDays: 7, lastRunAt: null };
}
// 全站通知（公告）：管理员编辑内容并开关；注册用户打开小程序时弹窗（开关关闭则完全不弹）
if (!serverConfig.notice || typeof serverConfig.notice !== 'object') {
  serverConfig.notice = { enabled: false, title: '', content: '', images: [], attachments: [], updatedAt: '' };
} else {
  // 兼容旧结构（早期只有 enabled/title/content）
  if (!Array.isArray(serverConfig.notice.images)) serverConfig.notice.images = [];
  if (!Array.isArray(serverConfig.notice.attachments)) serverConfig.notice.attachments = [];
}

// saveJSON 的「内容比对缓存」：必须在任何 saveJSON 调用之前声明。
// （启动期的 API Key「明文→密文」迁移会调用 saveJSON；若声明晚于该调用会触发 TDZ 引用错误，
//   被迁移的 try/catch 静默吞掉，表现为「内存已加密、磁盘未回写、明文密钥残留」。）
const __lastSavedText = new Map();
// 每个数据文件上一次生成 .bak 的时间（用于限频，避免高频写入时反复整文件拷贝）
const __lastBakAt = new Map();

// ─── API Key 网关（公网鉴权）─── 客户端须携带 API Key（优先级：POKER_API_KEY > config.json apiKey）；
// 留空（默认）= 开放模式不校验，兼容本地/内网部署。
if (typeof serverConfig.apiKey !== 'string') serverConfig.apiKey = '';
// 赛季配置（分赛季积分排名）：seasons 为赛季列表，defaultSeasonId 为休赛期默认归属
if (!Array.isArray(serverConfig.seasons)) serverConfig.seasons = [];
// 自定义积分类型注册表（「大师积分」等；见 scoreTypesList）
if (!Array.isArray(serverConfig.scoreTypes)) serverConfig.scoreTypes = [];

// ─── 排行榜「维度榜单」注册表 ───
// 与积分榜并列、各自独立的榜单：只换排序维度与展示值，不改动任何账号数据/资产/段位。
// ?board=winrate|cashes|participations；缺省 / 'points' = 内置积分榜；其余值 = 自定义积分类型 id。
const RANK_METRIC_BOARDS = {
  winrate:        { name: '胜率',   icon: '🎯', unit: '%'  },
  cashes:         { name: '进圈',   icon: '💰', unit: '次' },
  participations: { name: '参赛',   icon: '🃏', unit: '场' },
};
const RANK_BOARD_UNITS = { points: '分', winrate: '%', cashes: '次', participations: '场', master: '分' };

// ─── 大师赛固定榜（内置，恒存在、不可停用） ───
// 只统计「大师赛」（tournamentType === 'master'）赛事的战绩与积分：
//   赛季大师赛（分）/ 赛季参赛 / 赛季进圈 / 赛季冠军 / 总参赛 / 总进圈 / 总冠军 / 总积分
// 其余榜单（积分 / 胜率 / 进圈 / 参赛 / 自定义积分）恒统计**全部赛事**（含大师赛）。
const MASTER_BOARD_ID = 'master';
const MASTER_BOARD_NAME = '大师赛';
const MASTER_BOARD_ICON = '🎖';
function isMasterEvent(h) {
  return !!h && String(h.tournamentType || '') === 'master';
}
// 大师赛「分」：
//  ① 若后台建了名字带「大师」的自定义积分列（如 大师积分 / 大师分）→ **只取该列**（最贴合业务口径）；
//  ② 否则：该场若有任意自定义积分 → 取合计；③ 再否则：取该场内积分。
// （①②③ 都不会重复计分，且绝不掺入非大师赛场次。）
function masterScoreOf(h, ctx) {
  if (!h) return 0;
  const sc = (h.scores && typeof h.scores === 'object') ? h.scores : null;
  const mainId = ctx && ctx.id ? ctx.id : '';
  // ① 系统「大师分」优先（新建大师赛赛事奖励里的「大师分」列）
  if (mainId && sc && sc[mainId] != null) {
    const v = Number(sc[mainId]);
    if (Number.isFinite(v)) return v;
  }
  // ② 兼容历史：名字含「大师」的自定义积分列（老数据 / 用户自建「大师积分」）
  const fb = (ctx && ctx.fallbackIds) || [];
  let fbSum = 0;
  if (sc) {
    for (const id of fb) {
      const v = Number(sc[id]);
      if (Number.isFinite(v)) fbSum += v;
    }
  }
  if (fbSum > 0) return fbSum;
  // ③ 该场有其它自定义积分 → 合计；④ 再否则取该场内积分
  let sum = 0;
  if (sc) {
    for (const k in sc) {
      if (k === mainId) continue;
      const v = Number(sc[k]);
      if (Number.isFinite(v)) sum += v;
    }
  }
  return sum > 0 ? sum : (Number(h.points) || 0);
}

// ─── 每个榜单的默认赛季（config.boardSeasons） ───
// 榜单 id → 赛季 id（'' / 缺省 = 跟随「最新赛季」的全局默认）。管理后台「榜单排名」页可逐个设置，
// 也可一键把同一赛季套用到全部榜单；仅影响各榜单的**默认展示赛季**，不改任何战绩归属。
if (!serverConfig.boardSeasons || typeof serverConfig.boardSeasons !== 'object' || Array.isArray(serverConfig.boardSeasons)) {
  serverConfig.boardSeasons = {};
}
function boardSeasonOf(boardId) {
  const raw = serverConfig.boardSeasons || {};
  const v = raw[String(boardId || '')];
  if (!v || v === '__default__') return '';
  if (v === '__all__') return '__all__';
  return (serverConfig.seasons || []).some(s => s && s.id === v) ? v : '';
}
// 该榜单实际生效的默认赛季（榜单专属 → 全局默认最新赛季 → 终身累计）
function boardDefaultSeason(boardId) {
  return boardSeasonOf(boardId) || defaultDisplaySeasonId() || '__all__';
}
// 当前全部榜单元 id（内置积分 + 自定义积分类型 + 维度榜）——「一键套用到全部榜单」用
// 与「大师赛固定榜」重名的自定义积分类型（历史上可能手建过「大师赛」独立榜单）：
// 它们只会造成「两个大师赛榜、数字还不一样」的混乱 —— 从榜单/选手端列表里隐藏，
// 但**数据保留**：大师赛榜计分仍会读取这些列（见 masterScoreOf 的「名字含大师」兜底）。
function isMasterLikeScoreName(name) {
  const s = String(name || '').replace(/\s+/g, '');
  return /^(大师赛|大师榜|大师赛榜|大师积分榜|大师赛积分)$/.test(s);
}
function boardScoreTypes() {
  return scoreTypesList({ includeArchived: true }).filter(t => !isMasterLikeScoreName(t.name));
}
function RANK_ALL_BOARD_IDS() {
  return ['points', MASTER_BOARD_ID]
    .concat(boardScoreTypes().map(t => t.id))
    .concat(Object.keys(RANK_METRIC_BOARDS))
    .concat(customBoardsList().map(b => b.id));
}

// ─── 自定义榜单（管理员按「赛事类型 + 日期范围」自定义的排行榜）───
// 存 serverConfig.customBoards：{ id, name, icon, types[], dateFrom, dateTo, seasonId, createdAt }
// 计分口径 = 所选类型赛事（可限定日期）累计的内置积分（h.points）；无匹配战绩则为空榜。
// 兼容旧数据：仅含 tournamentIds 而无 types 的榜单继续按赛事组合统计。
const CUSTOM_BOARD_TYPES = [
  { id: 'daily', name: '日赛' },
  { id: 'weekly', name: '周赛' },
  { id: 'monthly', name: '月赛' },
  { id: 'master', name: '大师赛' },
  { id: 'champion', name: '冠军赛' },
  { id: 'invitational', name: '邀请赛' },
  { id: 'entertainment', name: '娱乐赛（全部）' },
  { id: 'entertainment_mushroom', name: '娱乐赛 · 蘑菇游戏' },
  { id: 'entertainment_hotpot', name: '娱乐赛 · 火锅游戏' },
  { id: 'entertainment_highhand', name: '娱乐赛 · 高手牌池' },
  { id: 'entertainment_fishpool', name: '娱乐赛 · 鱼塘池' },
  { id: 'entertainment_squid', name: '娱乐赛 · 鱿鱼标记' },
  { id: 'entertainment_squidpool', name: '娱乐赛 · 鱿鱼池' },
  { id: 'entertainment_standup', name: '娱乐赛 · 起立游戏' },
  { id: 'entertainment_hell', name: '娱乐赛 · 地狱游戏' },
  { id: 'entertainment_rollercoaster', name: '娱乐赛 · 过山车' },
  { id: 'entertainment_firetruck', name: '娱乐赛 · 消防车' },
  { id: 'entertainment_72', name: '娱乐赛 · 7-2 游戏' },
  { id: 'entertainment_bombbonus', name: '娱乐赛 · 炸弹奖励' },
  { id: 'entertainment_bounty', name: '娱乐赛 · 赏金猎人' },
  { id: 'entertainment_bombpot', name: '娱乐赛 · 炸弹池' },
  { id: 'entertainment_ocean', name: '娱乐赛 · 海洋游戏' },
  { id: 'entertainment_bubble', name: '娱乐赛 · 泡泡局' },
  { id: 'entertainment_trafficlight', name: '娱乐赛 · 红绿灯' },
  { id: 'entertainment_monopoly', name: '娱乐赛 · 大富翁' },
];
function customBoardsList() {
  const arr = Array.isArray(serverConfig.customBoards) ? serverConfig.customBoards : [];
  return arr
    .filter(b => b && /^cb_[0-9a-z_]+$/i.test(String(b.id || '')))
    .map(b => ({
      id: String(b.id),
      name: String(b.name || '自定义榜单').slice(0, 20),
      icon: String(b.icon || '🏅').slice(0, 4),
      types: Array.isArray(b.types) ? b.types.map(String).filter(Boolean) : [],
      dateFrom: String(b.dateFrom || ''),
      dateTo: String(b.dateTo || ''),
      tournamentIds: Array.isArray(b.tournamentIds) ? b.tournamentIds.map(String).filter(Boolean) : [],
      seasonId: String(b.seasonId || ''),
      createdAt: b.createdAt || '',
    }));
}
function customBoardById(id) {
  const s = String(id || '');
  return customBoardsList().find(b => b.id === s) || null;
}
// 战绩是否命中自定义榜的类型 + 日期口径
function customBoardMatch(cb, h) {
  if (!cb || !h) return false;
  const date = String(h.date || '').slice(0, 10);
  if (cb.dateFrom && (!date || date < cb.dateFrom)) return false;
  if (cb.dateTo && (!date || date > cb.dateTo)) return false;
  const types = Array.isArray(cb.types) ? cb.types : [];
  if (!types.length) {
    // 旧数据：按赛事 id 组合
    return (cb.tournamentIds || []).includes(String(h.tournamentId || ''));
  }
  const tt = String(h.tournamentType || '');
  return types.some(t => (t === 'entertainment' ? tt.indexOf('entertainment') === 0 : tt === t));
}

// ─── 管理后台固定入口 ───
// 后台固定在 /admin（登录页 /admin/login），不再隐藏随机路径，便于用户记忆与文档化。
// 域名根路径留给选手端（未登录→登录页 / 已登录→用户中心）。
const ADMIN_PATH = '/admin';
if (typeof serverConfig.defaultSeasonId !== 'string') serverConfig.defaultSeasonId = '';
// —— API Key 加密存储：明文仅「生成 / 轮换」时一次性返回，落盘为 AES-256-GCM 密文，避免配置泄漏即失守 ——
const API_KEY_ENC_ALGO = 'aes-256-gcm';
function apiKeyEncSecret() {
  const env = process.env.POKER_API_KEY_ENC_SECRET;
  const seed = (env && env.length >= 8) ? env : 'PokerClub.apiKey.enc.v1';
  return crypto.createHash('sha256').update(seed).digest();
}
function encryptApiKey(plain) {
  if (!plain) return '';
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(API_KEY_ENC_ALGO, apiKeyEncSecret(), iv);
  const ct = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64');
}
function decryptApiKey(enc) {
  if (!enc) return '';
  try {
    const buf = Buffer.from(String(enc), 'base64');
    const iv = buf.slice(0, 12);
    const tag = buf.slice(12, 28);
    const ct = buf.slice(28);
    const decipher = crypto.createDecipheriv(API_KEY_ENC_ALGO, apiKeyEncSecret(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  } catch (e) { return ''; }
}
function maskApiKey(k) {
  const s = String(k || '');
  if (s.length <= 8) return s ? '****' : '';
  return s.slice(0, 6) + '****' + s.slice(-4);
}
// 启动迁移：旧明文 key 自动转为密文落盘（环境变量 POKER_API_KEY 覆盖优先）
if (serverConfig.apiKey && !serverConfig.apiKeyEnc) {
  try {
    serverConfig.apiKeyEnc = encryptApiKey(serverConfig.apiKey);
    delete serverConfig.apiKey;
    saveJSON(CONFIG_FILE, serverConfig);
  } catch (e) { console.error('[!] API Key「明文→密文」迁移失败（明文兜底仍可用，可到后台「系统设置 → API 密钥」轮换一次）：', e && e.message); }
}
function getApiKey() {
  const fromEnv = process.env.POKER_API_KEY;
  if (fromEnv && fromEnv.length) return fromEnv;
  if (serverConfig.apiKeyEnc) return decryptApiKey(serverConfig.apiKeyEnc);
  return serverConfig.apiKey || ''; // 兼容未迁移的旧明文
}
// 从请求头或查询参数取出客户端携带的 key（HTTP 与 WS 握手共用）
function reqApiKeyOf(req, url) {
  const h = (req.headers && (req.headers['x-api-key'] || req.headers['X-API-Key'] || req.headers['x_api_key'])) || '';
  const q = (url && url.searchParams && (url.searchParams.get('apikey') || url.searchParams.get('apiKey'))) || '';
  return { header: String(h), query: String(q) };
}
function checkApiKey(req, url) {
  if (process.env.POKER_API_KEY_DISABLED === '1') return true; // 回归测试专用开关：临时开放，生产不设置
  const key = getApiKey();
  if (!key) return true;               // 开放模式：不校验
  if (req.method === 'OPTIONS') return true; // 预检放行
  const { header, query } = reqApiKeyOf(req, url);
  return key === header || key === query;
}

// ─── 分赛季积分排名（赛季归属解析 + 历史迁移）───
// 归属解析须与前端 js/store.js 的 resolveSeasonByDate / resolveActiveSeason 保持同函数体。
const SEASON_UNSORTED = '__unsorted__'; // 休赛期 / 跨赛季 / 历史未归类 的统一桶

// 给定时间戳返回所属赛季 id（结算打标）；归属含已归档赛季（归档≠抹历史），「进行中」判断才排除归档
function resolveSeasonByDate(ts, seasons, defaultSeasonId) {
  const t = new Date(ts).getTime();
  if (!isFinite(t)) return defaultSeasonId || SEASON_UNSORTED;
  const list = Array.isArray(seasons) ? seasons : [];
  const hit = list.filter(s => new Date(s.startAt).getTime() <= t && t <= new Date(s.endAt).getTime());
  if (hit.length === 0) return defaultSeasonId || SEASON_UNSORTED;
  if (hit.length === 1) return hit[0].id;
  // 重叠：取 startAt 最早者（"基础赛季"优先），保证单点唯一归属
  return hit.sort((a, b) => new Date(a.startAt) - new Date(b.startAt))[0].id;
}

// 当前进行中赛季（用于后台"当前赛季"标识 / 选手端默认展示）
function resolveActiveSeason(now, seasons, defaultSeasonId) {
  const t = new Date(now).getTime();
  const list = Array.isArray(seasons) ? seasons : [];
  const active = list.filter(s => !s.archived && new Date(s.startAt).getTime() <= t && t <= new Date(s.endAt).getTime());
  if (active.length) return active.sort((a, b) => new Date(b.startAt) - new Date(a.startAt))[0].id;
  return defaultSeasonId || null; // null = 休赛期
}

// 迁移：按 finishedAt 为存量战绩回填 seasonId（幂等可重跑）；未命中者不固化标注，查榜时按日期实时解析
function migrateSeasonIds() {
  const seasons = serverConfig.seasons || [];
  if (!seasons.length) return; // 尚未配置任何赛季 → 无需回填
  let changed = false;
  for (const u of users) {
    if (!u || !Array.isArray(u.history) || !u.history.length) continue;
    let uChanged = false;
    for (const h of u.history) {
      const sid = resolveSeasonByDate(h.finishedAt || h.date, seasons, '');
      if (!sid || sid === SEASON_UNSORTED) continue;
      if (h.seasonId !== sid) { h.seasonId = sid; uChanged = true; }
    }
    if (uChanged) changed = true;
  }
  if (changed) { saveUsers(); console.log('[赛季迁移] 已为存量战绩回填 seasonId'); }
}

// 取一条 history 记录的赛季归属：优先用已打标签，未打标者按日期实时解析（兼容存量数据 / 本地会员镜像）
function historySeasonId(h, seasons, defaultSeasonId) {
  if (h && h.seasonId) return h.seasonId;
  return resolveSeasonByDate((h && (h.finishedAt || h.date)) || '', seasons, defaultSeasonId);
}

// 默认展示赛季（"当前"口径：排行榜缺省、段位口径）：取最新的非归档赛季（startAt 最大）；
// 无赛季时回退 defaultSeasonId；再无则 null（= 终身累计口径，兼容未配置赛季的部署）。
function defaultDisplaySeasonId() {
  const list = (serverConfig.seasons || []).filter(s => !s.archived);
  if (list.length) {
    return list.slice().sort((a, b) => new Date(b.startAt) - new Date(a.startAt))[0].id;
  }
  return serverConfig.defaultSeasonId || null;
}

// 取会员在指定赛季的积分；seasonId 为空或 '__all__' → 终身累计
function seasonPointsOf(history, seasonId, seasons, defaultSeasonId) {
  const hs = Array.isArray(history) ? history : [];
  if (!seasonId || seasonId === '__all__') return hs.reduce((s, h) => s + (h.points || 0), 0);
  return hs.filter(h => historySeasonId(h, seasons, defaultSeasonId) === seasonId)
           .reduce((s, h) => s + (h.points || 0), 0);
}

// 会员展示口径：段位按「默认展示赛季」积分计算（无赛季时 = 终身累计，兼容旧部署）；
// 同时给出本赛季积分与终身累计，供各端展示（段位跟赛季走）。
function memberPointsView(u) {
  const history = (u && u.history) || [];
  const seasonId = defaultDisplaySeasonId();
  const seasonPoints = seasonPointsOf(history, seasonId, serverConfig.seasons, serverConfig.defaultSeasonId);
  const lifetimePoints = history.reduce((s, h) => s + (h.points || 0), 0);
  const s = (serverConfig.seasons || []).find(x => x.id === seasonId);
  return {
    seasonId: seasonId || '',
    seasonName: (s && s.name) || '',
    seasonStartAt: (s && s.startAt) || '',   // 赛季区间（供档案 / 列表展示，说明积分口径归属）
    seasonEndAt: (s && s.endAt) || '',
    seasonPoints,
    lifetimePoints,
  };
}

// 一组战绩的统计口径（参赛 / 进圈 / 冠亚季军 / 奖励积分）——分赛季与累计共用同一套计算，
// 保证两端展示一致（避免各处 reduce 写法漂移）。
// 自定义积分（scores）按类型 id 累加：{ [scoreTypeId]: 数值 }，与内置「积分」完全独立。
function sumScores(arr) {
  const out = {};
  for (const h of (Array.isArray(arr) ? arr : [])) {
    const sc = h && h.scores;
    if (!sc || typeof sc !== 'object') continue;
    for (const k of Object.keys(sc)) {
      const v = Number(sc[k]) || 0;
      if (v) out[k] = (out[k] || 0) + v;
    }
  }
  return out;
}
function statsOf(arr) {
  const hs = Array.isArray(arr) ? arr : [];
  return {
    participations: hs.length,
    cashes: hs.filter(h => h.cashed).length,
    wins: hs.filter(h => h.position === 1).length,
    runnerUps: hs.filter(h => h.position === 2).length,
    thirds: hs.filter(h => h.position === 3).length,
    points: hs.reduce((s, h) => s + (h.points || 0), 0),
    scores: sumScores(hs),
  };
}

// 会员「本赛季」战绩统计（seasonId 为空 → 等同于累计，兼容未配置赛季的旧部署）
function seasonStatsOf(u, seasonId) {
  const history = (u && u.history) || [];
  const sid = seasonId || defaultDisplaySeasonId();
  if (!sid || sid === '__all__') return { seasonId: sid || '', ...statsOf(history) };
  const seasons = serverConfig.seasons || [];
  const defSeason = serverConfig.defaultSeasonId || '';
  return {
    seasonId: sid,
    ...statsOf(history.filter(h => historySeasonId(h, seasons, defSeason) === sid)),
  };
}

// ─── 自定义积分类型（如「大师积分」）────────────────────────────────────
// 与内置「积分」完全独立：不进资产台账、不参与段位，仅用于生成**独立榜单**（同样可分赛季）。
// 赛事奖励圈里带 scoreTypeId 的列就是该类型的发放来源；这里维护类型注册表（改名 / 图标 / 停用）。
// ─── 系统内置「大师分」积分类型 ───
// 只在大师赛赛事的奖励圈出现（建赛界面按类型自动挂列），只喂「大师赛固定榜」。
// 它**不是**自定义积分类型：不出现在「积分类型」管理页、也不作为「独立榜单」出现在榜单切换里，
// 避免和用户自建的「大师积分」独立榜单混在一起。
const MASTER_SCORE_TYPE_ID = 's_master_points';
const MASTER_SCORE_TYPE_NAME = '大师分';
function ensureMasterScoreType() {
  if (!Array.isArray(serverConfig.scoreTypes)) serverConfig.scoreTypes = [];
  const hit = serverConfig.scoreTypes.find(t => t && normalizeScoreTypeId(t.id) === MASTER_SCORE_TYPE_ID);
  if (hit) {
    let changed = false;
    if (hit.system !== 'master') { hit.system = 'master'; changed = true; }
    if (!hit.archived) { hit.archived = false; }
    if (changed) { try { saveJSON(CONFIG_FILE, serverConfig); } catch (e) { /* 下次保存再写 */ } }
    return;
  }
  serverConfig.scoreTypes.push({
    id: MASTER_SCORE_TYPE_ID,
    name: MASTER_SCORE_TYPE_NAME,
    icon: '🎖',
    color: '#FFB300',
    system: 'master',   // 系统类型：仅大师赛可用，前台不单独展示为榜单
    archived: false,
    showInMine: false,
    createdAt: new Date().toISOString(),
  });
  try { saveJSON(CONFIG_FILE, serverConfig); } catch (e) { /* ignore */ }
}
function normalizeScoreTypeId(v) {
  const s = String(v || '').trim();
  return /^s_[A-Za-z0-9_-]{2,40}$/.test(s) ? s : '';
}
function scoreTypesList(opts) {
  const raw = Array.isArray(serverConfig.scoreTypes) ? serverConfig.scoreTypes : [];
  const arr = raw
    .filter(t => t && normalizeScoreTypeId(t.id))
    // 系统内置「大师分」只喂大师赛榜，不作为可管理的自定义积分类型 / 独立榜单出现
    .filter(t => (opts && opts.includeSystem) ? true : t.system !== 'master')
    .map(t => ({
      id: normalizeScoreTypeId(t.id),
      name: String(t.name || '自定义积分').slice(0, 20),
      icon: String(t.icon || '⭐').slice(0, 4),
      color: /^#[0-9a-fA-F]{3,8}$/.test(String(t.color || '')) ? t.color : '#b07cff',
      archived: !!t.archived,
      // 「我的」页展示开关（仅影响选手端「我的」页卡片；排名页筛选榜单恒展示，不受此影响）
      showInMine: t.showInMine !== false,
      createdAt: t.createdAt || '',
    }));
  return (opts && opts.includeArchived) ? arr : arr.filter(t => !t.archived);
}
function scoreTypeById(id, opts) {
  const sid = normalizeScoreTypeId(id);
  if (!sid) return null;
  // 系统类型（大师分）必须能被结算识别，因此这里恒包含 system 类型
  return scoreTypesList({ includeArchived: !!(opts && opts.includeArchived), includeSystem: true }).find(t => t.id === sid) || null;
}
// 系统「大师分」类型必须在所有 const 初始化之后创建（避免 TDZ）
try { ensureMasterScoreType(); } catch (e) { console.error('[!] 初始化大师分类型失败:', e && e.message); }
// 会员自定义积分视图：赛季口径 + 终身累计（与 memberPointsView 同构，互不影响）
function memberScoresView(u) {
  const history = (u && u.history) || [];
  const sid = defaultDisplaySeasonId();
  const seasons = serverConfig.seasons || [];
  const def = serverConfig.defaultSeasonId || '';
  const filtered = (!sid || sid === '__all__')
    ? history
    : history.filter(h => historySeasonId(h, seasons, def) === sid);
  return { seasonId: sid || '__all__', season: sumScores(filtered), lifetime: sumScores(history) };
}

// 公告素材：exe 打包后静态根只读，上传文件统一落 DATA_DIR/notice-files，经 /api/notice-file/<id> 读取
const NOTICE_FILE_DIR = path.join(DATA_DIR, 'notice-files');
const NOTICE_FILE_MAX = 10 * 1024 * 1024; // 单个素材上限 10MB
const NOTICE_VIDEO_MAX = 30 * 1024 * 1024; // 风采视频上限 30MB（与公告附件分开限制）
const NOTICE_IMG_DATAURL = /^data:image\/(png|jpe?g|gif|webp|bmp);base64,[A-Za-z0-9+/=]+$/i;
const NOTICE_VIDEO_DATAURL = /^data:video\/(mp4|webm|quicktime|x-m4v|ogg);base64,[A-Za-z0-9+/=\s]+$/i;
const NOTICE_FILE_MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.bmp': 'image/bmp',
  '.mp4': 'video/mp4', '.m4v': 'video/x-m4v', '.webm': 'video/webm', '.mov': 'video/quicktime', '.ogg': 'video/ogg',
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.txt': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.zip': 'application/zip',
};
function noticeFileDir() {
  if (!fs.existsSync(NOTICE_FILE_DIR)) fs.mkdirSync(NOTICE_FILE_DIR, { recursive: true });
  return NOTICE_FILE_DIR;
}
function safeNoticeFileName(name) {
  const base = String(name || 'file').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').replace(/^\.+/, '').trim().slice(0, 80);
  return base || 'file';
}
// 按 id 定位素材文件（文件名格式：<id>__<原名>）
function findNoticeFile(id) {
  const key = String(id || '');
  if (!key) return null;
  try {
    const dir = noticeFileDir();
    const f = fs.readdirSync(dir).find(x => x.startsWith(key + '__'));
    if (!f) return null;
    const full = path.join(dir, f);
    const ext = path.extname(f).toLowerCase();
    return { name: f.slice(f.indexOf('__') + 2), full, size: fs.statSync(full).size, mime: NOTICE_FILE_MIME[ext] || 'application/octet-stream' };
  } catch (e) { return null; }
}
function noticeFileUrl(id) { return '/api/notice-file/' + String(id || ''); }

// 下发给客户端的通知：图片 / 附件 URL 自动带上 API Key，
// 使网页 <img> 与小程序 downloadFile **无需额外处理**即可直接预览。
function noticeForClient() {
  const n = serverConfig.notice || {};
  const key = getApiKey();
  const withKey = (u) => {
    const s = String(u || '');
    if (!s) return '';
    if (!key) return s;
    return s + (s.indexOf('?') >= 0 ? '&' : '?') + 'apikey=' + encodeURIComponent(key);
  };
  return {
    enabled: !!n.enabled,
    title: n.title || '',
    content: n.content || '',
    updatedAt: n.updatedAt || '',
    images: (Array.isArray(n.images) ? n.images : []).map(x => ({ id: x.id, name: x.name || '', url: withKey(noticeFileUrl(x.id)) })),
    attachments: (Array.isArray(n.attachments) ? n.attachments : []).map(x => ({
      id: x.id, name: x.name || '', size: x.size || 0, mime: x.mime || '', url: withKey(noticeFileUrl(x.id)),
    })),
  };
}

// ─── 数据持久化 ───

function loadJSON(file, fallback) {
  // ⚠️ BOM 兼容： PowerShell 5.1 的 Out-File -Encoding UTF8、部分手工编辑器都会写出带
  //    U+FEFF 头的 JSON；JSON.parse 遇到 BOM 直接 SyntaxError → 整份配置读取失败静默退回
  //    默认值（安装向导设的自定义端口就是这样丢的：config.json 带 BOM → httpPort 读不到 → 80）。
  //    这里统一剥掉 BOM 再解析；同时把 .bak / .corrupt 路径也走同一清洗。
  const tryRead = (p) => {
    let raw = fs.readFileSync(p, 'utf8');
    if (raw.charCodeAt(0) === 0xFEFF) raw = raw.slice(1);
    return JSON.parse(raw);
  };
  // 短暂同步重试：安装/升级时旧进程被杀、杀毒扫描会短暂锁住文件（EBUSY/EPERM）。
  // 这类「读不到」**绝不能**当成「文件损坏」，否则会拿 5 分钟前的 .bak 覆盖当前数据 →「重装后数据回到从前」。
  const sleepSync = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch (e) { /* ignore */ } };
  let lastErr = null;
  for (let i = 0; i < 6; i++) {
    try {
      return tryRead(file);
    } catch (e) {
      lastErr = e;
      if (e && e.code === 'ENOENT') return fallback; // 首次运行：文件不存在属正常
      const ioErr = e && (e.code === 'EBUSY' || e.code === 'EPERM' || e.code === 'EACCES' || e.code === 'EMFILE' || e.code === 'EAGAIN');
      if (ioErr) { sleepSync(150); continue; } // 只是被占用：等锁释放后重试
      break; // JSON 语法错误（真损坏）→ 跳出
    }
  }
  const isSyntax = lastErr instanceof SyntaxError;
  const isIo = lastErr && (lastErr.code === 'EBUSY' || lastErr.code === 'EPERM' || lastErr.code === 'EACCES' || lastErr.code === 'EMFILE' || lastErr.code === 'EAGAIN');
  if (isIo) {
    // 仍被占用：本次启动先读 .bak 兜底，但**绝不覆盖主文件**（主文件才是最新数据）
    try {
      const data = tryRead(file + '.bak');
      console.error('[!] 数据文件被占用，本次先按 .bak 读取（主文件未改动）：', path.basename(file));
      return data;
    } catch (e2) { return fallback; }
  }
  // 真损坏：把坏文件改名留证，再从 .bak 读（不复制、不回写，等下次保存覆盖）
  try {
    const bad = file + '.corrupt-' + Date.now();
    fs.renameSync(file, bad);
    console.error('[×] 数据文件损坏，已改名留证：', bad, '（原因：' + (lastErr && lastErr.message) + '）');
  } catch (e4) { /* 改名失败也不能阻断启动 */ }
  try {
    const data = tryRead(file + '.bak');
    console.error('[!] 已从 .bak 载入（' + path.basename(file) + '.bak）');
    return data;
  } catch (e3) { /* .bak 也坏 / 不存在 */ }
  console.error('[×] 无可用备份，' + path.basename(file) + ' 将以空数据启动（原文件已留证，不会被静默删除）');
  return isSyntax ? fallback : fallback;
}

// 落盘优化（抗压 + 可靠性）：
//  1) 内容与上次写入完全一致则直接跳过 —— 大量操作会顺带 saveUsers()，但未必真的改了数据，
//     跳过后可省掉整文件（users.json/tournaments.json 数百 KB）的重复序列化与写入。
//  2) 原子写：先写临时文件再 rename —— 避免写一半崩溃把数据文件写坏（rename 是原子操作）。
// 注：比对缓存 __lastSavedText 的声明已上移到文件顶部（早于任何 saveJSON 调用），
//     否则启动期的「明文密钥→密文」迁移会触发 TDZ 报错并静默跳过落盘。
function saveJSON(file, data) {
  let text;
  try {
    text = JSON.stringify(data, null, 2);
  } catch (e) {
    console.error('[!] 数据序列化失败:', file, e.message);
    return;
  }
  if (__lastSavedText.get(file) === text) return; // 内容没变，跳过整文件重写
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = file + '.tmp' + process.pid;
    fs.writeFileSync(tmp, text);
    // 覆盖前留一份上一版 .bak（每文件最多 5 分钟一次，避免频繁 IO 抖动）：
    // 万一主文件被外部原因写坏，loadJSON 可自动回滚到这份可用副本。
    try {
      if (fs.existsSync(file)) {
        const lastBak = __lastBakAt.get(file) || 0;
        if (Date.now() - lastBak > 5 * 60 * 1000) {
          fs.copyFileSync(file, file + '.bak');
          __lastBakAt.set(file, Date.now());
        }
      }
    } catch (eBak) { /* .bak 失败不影响主写入 */ }
    fs.renameSync(tmp, file);
    __lastSavedText.set(file, text);
  } catch (e) {
    console.error('[!] 数据保存失败:', file, e.message);
  }
}

// 一键全量备份前：把全部内存态强制落盘，确保备份包含「尚未触发 saveJSON 的最新变更」，
// 杜绝「内存有、磁盘无、备份漏」的遗漏（全量迁移级备份的核心保障）。
function flushAllData() {
  try { saveJSON(USERS_FILE, users); } catch (e) {}
  try { saveJSON(TOURNAMENTS_FILE, tournaments); } catch (e) {}
  try { saveJSON(TOURNAMENT_HISTORY_FILE, tournamentHistory); } catch (e) {}
  try { saveJSON(OPERATION_LOG_FILE, operationLogs); } catch (e) {}
  try { saveJSON(ASSET_RECORD_FILE, assetRecords); } catch (e) {}
  try { saveJSON(STORES_FILE, stores); } catch (e) {}   // 门店数据（含 reportMail 配置）
  try { saveJSON(LOCAL_FLOW_FILE, localFlow); } catch (e) {}
  try { saveJSON(ADMIN_FILE, admins); } catch (e) {}
  try { saveJSON(CONFIG_FILE, serverConfig); } catch (e) {}
  try { saveJSON(SHOWCASE_FILE, showcase); } catch (e) {}
  try { saveJSON(RECHARGE_FILE, rechargeOrders()); } catch (e) {}
}

// ── 恢复备份：内存已切换，后台分片落盘 ──
// 前端可通过 GET /api/admin/restore-status 观察 running/done，避免「恢复后不敢刷新」。
let __restoreState = { running: false, done: false, error: '', startedAt: 0, finishedAt: 0, counts: null };
const __yieldLoop = () => new Promise((r) => setImmediate(r));

async function restorePersistAsync(snap, me) {
  const st = __restoreState;
  try {
    const jobs = [
      [USERS_FILE, snap.users],
      [TOURNAMENTS_FILE, snap.tournaments],
      [TOURNAMENT_HISTORY_FILE, snap.tournamentHistory],
      [OPERATION_LOG_FILE, snap.operationLogs],
      [ASSET_RECORD_FILE, snap.assetRecords], // 资产台账是「只增不改」的对账依据，恢复后必须落盘（否则重启即丢）
      [LOCAL_FLOW_FILE, snap.localFlow],
      [STORES_FILE, snap.stores],
      [ADMIN_FILE, snap.admins],
      [CONFIG_FILE, snap.serverConfig],
      [RECHARGE_FILE, snap.rechargeOrders],
    ];
    for (const job of jobs) {
      saveJSON(job[0], job[1]);
      await __yieldLoop(); // 让出事件循环：恢复期间其它请求仍然可用（这是「无法连接」的根治点）
    }
    // 选手风采（内存已切换，直接落盘）
    try { saveJSON(SHOWCASE_FILE, showcase); } catch (e) {}
    // 其它数据文件（支持子目录 / 二进制，防目录穿越）
    const extraFiles = snap.extraFiles || {};
    const extraKeys = Object.keys(extraFiles);
    for (let i = 0; i < extraKeys.length; i++) {
      const rel = extraKeys[i];
      const clean = String(rel).replace(/\\/g, '/');
      if (clean.includes('..') || /^[A-Za-z]:/i.test(clean) || clean.startsWith('/')) continue;
      const entry = extraFiles[rel];
      if (entry === null || entry === undefined) continue; // 读取失败的占位不写回
      let content = null, isBinary = false, binData = '';
      if (entry && typeof entry === 'object' && entry.type) {
        if (entry.type === 'binary') { isBinary = true; binData = String(entry.data || ''); }
        else if (entry.type === 'json') { try { content = JSON.stringify(entry.data, null, 2); } catch (e) { continue; } }
        else { content = String(entry.data == null ? '' : entry.data); }
      } else {
        if (!clean.toLowerCase().endsWith('.json')) continue;
        try { content = JSON.stringify(entry, null, 2); } catch (e) { continue; }
      }
      const target = path.join(DATA_DIR, clean);
      if (target !== DATA_DIR && !target.startsWith(DATA_DIR + path.sep)) continue;
      try {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        if (isBinary) fs.writeFileSync(target, Buffer.from(binData, 'base64'));
        else fs.writeFileSync(target, content, 'utf8');
      } catch (e2) { /* 单个文件失败不影响整体 */ }
      if (i % 20 === 19) await __yieldLoop();
    }
    // 公告素材（图片 / 附件）→ notice-files 目录
    const dir = noticeFileDir();
    const bins = snap.binaryFiles || [];
    for (let i = 0; i < bins.length; i++) {
      const b = bins[i];
      if (b && b.rel && b.data) {
        const name = path.basename(String(b.rel).replace(/\\/g, '/'));
        if (name && !/[\/\\]/.test(name)) {
          try { fs.writeFileSync(path.join(dir, name), Buffer.from(String(b.data), 'base64')); } catch (e2) { /* ignore */ }
        }
      }
      if (i % 20 === 19) await __yieldLoop();
    }
    st.done = true;
    try {
      logOperation(me, 'restore_data', {
        context: `一键恢复备份（服务器迁移导入）→ 用户 ${snap.users.length} / 赛事 ${snap.tournaments.length} / 充值订单 ${(snap.rechargeOrders || []).length} / 素材 ${bins.length} / 额外文件 ${extraKeys.length}`,
      });
    } catch (e) { /* 日志失败不影响恢复 */ }
    broadcastAccountUpdated();
  } catch (e) {
    st.error = (e && e.message) || String(e);
    console.error('[!] 恢复备份落盘失败:', st.error);
  } finally {
    st.running = false;
    st.finishedAt = Date.now();
  }
}

// 定时全量落盘（每 60 秒）：即使进程被强杀 / 系统直接关机，最多只丢失最近 1 分钟内尚未落盘的变更。
const __autosaveTimer = setInterval(() => { try { flushAllData(); } catch (e) { /* 落盘失败下次再试 */ } }, 60 * 1000);
if (__autosaveTimer.unref) __autosaveTimer.unref();

// 退出兜底：SIGINT / SIGTERM / 正常 exit 一律先全量落盘再走（托盘「停止服务器」走优雅停机接口）
process.on('exit', () => { try { flushAllData(); } catch (e) { /* ignore */ } });
['SIGINT', 'SIGTERM'].forEach((sig) => {
  process.on(sig, () => { try { flushAllData(); } catch (e) { /* ignore */ } process.exit(0); });
});
// 默认强制接口鉴权：无 key 时启动自动生成并持久化（网页端自动注入；小程序填 config.js）；
// 测试可设 POKER_API_KEY_DISABLED=1 恢复开放模式（仅测试用）。
if (process.env.POKER_API_KEY_DISABLED !== '1' && !getApiKey()) {
  try {
    const freshKey = crypto.randomBytes(24).toString('hex');
    serverConfig.apiKeyEnc = encryptApiKey(freshKey); // 与「生成/轮换」一致：落盘一律为密文
    delete serverConfig.apiKey;
    saveJSON(CONFIG_FILE, serverConfig);
    console.log('[*] 未检测到 API Key，已自动生成并加密落盘、启用接口鉴权');
    console.log('    （本次明文仅在此处显示一次，请立即保存：' + freshKey + '）');
    console.log('    后台「系统设置 → API 密钥」需通过超级管理员身份验证后查看；小程序请填 config.js 的 API_KEY');
  } catch (e) {
    console.error('[!] 自动生成 API Key 失败：', e.message);
  }
}

// 用户列表 [{ id, nickname, phone, passwordHash, balance, tickets, monthlyTickets, championCards, totalRecharge, createdAt, token, transactions[] }]

// 启动耗时打点（POKER_PROFILE_STARTUP=1 时输出，便于定位万级数据下的启动热点）
const _ST0 = Date.now();
const _stMark = (label) => { if (process.env.POKER_PROFILE_STARTUP === '1') console.log('[startup] ' + label + ' ' + (Date.now() - _ST0) + 'ms'); };
_stMark('boot');
let users = loadJSON(USERS_FILE, []);
_stMark('users loaded');
// 用户 id → 用户 的索引缓存：避免按 id 线性查找（原 users.find 在万级用户 × 千级选手时退化为 O(n²)）。
// 写路径统一在 saveUsers() / users 重新赋值处失效，读路径无需关心一致性。
let _userByIdCache = null;
function userByIdMap() {
  if (!_userByIdCache) {
    _userByIdCache = new Map();
    for (const u of users) _userByIdCache.set(u.id, u);
  }
  return _userByIdCache;
}
// 通用响应短缓存（榜单 / 赛事列表等大 JSON）：启动迁移期 saveUsers() 就会清空它，
// 故声明必须早于 saveUsers 的首次调用，否则会触发 TDZ（Cannot access before initialization）。
const _respCache = new Map();
// 数据迁移：为历史用户补齐月票账户字段与冠军卡字段（默认 0），保证旧数据兼容
users.forEach(u => {
  if (u.monthlyTickets === undefined) u.monthlyTickets = 0;
  if (u.championCards === undefined) u.championCards = 0;
  if (!Array.isArray(u.invitations)) u.invitations = [];
  if (u.email === undefined) u.email = '';
  if (u.username === undefined) u.username = '';
  if (u.emailVerified === undefined) u.emailVerified = false;
  if (!u.emailNotify || typeof u.emailNotify !== 'object') u.emailNotify = { balanceConsume: false, subscribeFreq: 'none' };
  if (typeof u.emailNotify.balanceConsume !== 'boolean') u.emailNotify.balanceConsume = false;
  if (!['none', 'weekly', 'monthly'].includes(u.emailNotify.subscribeFreq)) u.emailNotify.subscribeFreq = 'none';
  // 多门店迁移：每个用户持有「按门店隔离资产」(storeAssets) + 一套「全局通用资产」(weekTicket/monthlyTickets/invitations/championCards 留在用户顶层)
  if (u.storeAssets === undefined || typeof u.storeAssets !== 'object') u.storeAssets = {};
  if (u.weekTicket === undefined) u.weekTicket = 0; // 全局周票（新资产，不绑定门店）
  if (u.storeId === undefined) u.storeId = MAIN_STORE_ID; // 注册归属门店（默认主店）
});
// 赛季迁移：启动时为存量战绩按 finishedAt 回填 seasonId（仅在已配置赛季时生效，幂等）
migrateSeasonIds();
// 比赛镜像（管理端广播维护 + 服务器报名操作更新）
let tournaments = loadJSON(TOURNAMENTS_FILE, []);
_stMark('tournaments loaded');

// 启动修复：补齐比赛中缺失的线上选手头像（与账号资料保持一致，确保大屏立即显示）
{
  let _avatarRepaired = false;
  for (const _t of tournaments) { if (fillPlayerAvatars(_t)) _avatarRepaired = true; }
  if (_avatarRepaired) saveJSON(TOURNAMENTS_FILE, tournaments);
}
let tournamentHistory = loadJSON(TOURNAMENT_HISTORY_FILE, {});
_stMark('history loaded');
// 本地会员流水镜像（浏览器同步）
let localFlow = loadJSON(LOCAL_FLOW_FILE, { members: [], transactions: [] });
if (!Array.isArray(localFlow.members)) localFlow.members = [];
if (!Array.isArray(localFlow.transactions)) localFlow.transactions = [];
// 门店（分店）列表：分店财务独立，每个分店独立账户
let stores = loadJSON(STORES_FILE, []);
if (!Array.isArray(stores)) stores = [];
// 选手风采：{ enabled:false, items:[{ id,name,photo,tags[],slogan,achievements[] }] }
let showcase = loadJSON(SHOWCASE_FILE, { enabled: false, items: [] });
if (!showcase || typeof showcase !== 'object') showcase = { enabled: false, items: [] };
if (!Array.isArray(showcase.items)) showcase.items = [];
if (typeof showcase.enabled !== 'boolean') showcase.enabled = false;
// 赛事标签：存量比赛统一补齐 tags 数组（自定义标签，用户端赛事卡片展示）
tournaments.forEach(t => { if (!Array.isArray(t.tags)) t.tags = []; });
// 多门店迁移：存量比赛 / 本地会员统一归属主店（storeId）
tournaments.forEach(t => { if (t.storeId === undefined) t.storeId = MAIN_STORE_ID; });
localFlow.members.forEach(m => { if (m.storeId === undefined) m.storeId = MAIN_STORE_ID; });
ensureStores();
// 风采照片迁移：把历史 base64 dataURL 照片转存为服务端文件（/api/notice-file/<id>），
// 避免 /api/showcase 下发巨大 base64 导致小程序 setData 超过 1MB 的性能告警。幂等：迁移后 photo 变为 URL，不再匹配。
(function migrateShowcasePhotos() {
  let changed = false;
  for (const it of showcase.items) {
    const p = it && typeof it.photo === 'string' ? it.photo : '';
    const m = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/i.exec(p);
    if (!m) continue;
    try {
      const extMap = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/jpg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp', 'image/bmp': '.bmp' };
      const ext = extMap[m[1].toLowerCase()] || '.png';
      const buf = Buffer.from(m[2], 'base64');
      if (!buf.length) continue;
      const id = genId('nf');
      const name = safeNoticeFileName('showcase' + ext);
      fs.writeFileSync(path.join(noticeFileDir(), id + '__' + name), buf);
      it.photo = noticeFileUrl(id);
      changed = true;
    } catch (e) { /* 单张失败不影响其余 */ }
  }
  if (changed) { try { saveJSON(SHOWCASE_FILE, showcase); console.log('[i] 风采照片已迁移为文件地址（消除 base64 体积）'); } catch (e) {} }
})();
// 风采 base64 照片 → 服务端文件（上传即时迁移 + 启动期存量迁移共用）：返回 /api/notice-file/<id>；非 base64 原样返回。
// 上传即时迁移可避免「后台/选手端网格直接渲染巨大 base64」导致的渲染失败（黑框）与 /api/showcase 体积膨胀。
function showcasePhotoToFile(p) {
  const s = String(p || '');
  const m = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/i.exec(s);
  if (!m) return s;
  try {
    const extMap = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/jpg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp', 'image/bmp': '.bmp' };
    const ext = extMap[m[1].toLowerCase()] || '.png';
    const buf = Buffer.from(m[2], 'base64');
    if (!buf.length) return s;
    const id = genId('nf');
    const name = safeNoticeFileName('showcase' + ext);
    fs.writeFileSync(path.join(noticeFileDir(), id + '__' + name), buf);
    return noticeFileUrl(id);
  } catch (e) { return s; }
}
// 会员镜像（本地会员，管理端广播维护）
let membersMirror = [];
// 活跃比赛ID镜像
let activeIdMirror = null;
// 管理员列表 [{id,username,phone?,passwordHash,token,role,createdAt}]；登录支持用户名或手机号；首个账号为 superadmin
let admins = loadJSON(ADMIN_FILE, []);
// 兼容旧格式：单管理员对象 → 迁移为数组
if (admins && !Array.isArray(admins)) {
  admins = [{
    id: genId('a'),
    username: admins.username,
    passwordHash: admins.passwordHash,
    token: admins.token || null,
    // 旧数据迁移：role 为 'owner' 升级为 'superadmin'
    role: admins.role === 'owner' ? 'superadmin' : (admins.role || 'superadmin'),
    isSuperAdmin: true,
    createdAt: admins.createdAt || new Date().toISOString(),
  }];
  saveJSON(ADMIN_FILE, admins);
}
let adminMigrated = false;
admins.forEach(a => {
  if (a.isSuperAdmin === undefined) {
    a.isSuperAdmin = a.role === 'superadmin' || a.role === 'owner';
    adminMigrated = true;
  }
  // 旧数据迁移：owner 统一升级为 superadmin（角色名统一）
  if (a.role === 'owner') {
    a.role = 'superadmin';
    adminMigrated = true;
  }
  if (a.email === undefined) {
    a.email = '';
    adminMigrated = true;
  }
  if (a.emailVerified === undefined) {
    a.emailVerified = false;
    adminMigrated = true;
  }
});
if (adminMigrated) saveAdmin();
let needUsersMigrate = false;
users.forEach(u => {
  if (u.memberNo === undefined || u.memberNo === null || isNaN(parseInt(u.memberNo, 10))) {
    u.memberNo = nextMemberNo();
    needUsersMigrate = true;
  }
});
if (needUsersMigrate) saveUsers();
// 操作日志 [{ id, ts, adminId, adminUsername, role, action, targetUser, details }]
let operationLogs = loadJSON(OPERATION_LOG_FILE, []);
// 资产变动流水（user_asset_record 的等价物）：门店资产填 storeId，全局资产 storeId=null；
// 只插入、不修改、不删除；报表与对账以本流水为准，资产快照字段仅用于页面展示。
let assetRecords = loadJSON(ASSET_RECORD_FILE, []);
// 报表异步导出任务（内存态，重启即失效）：taskId → { id, adminId, scope, fileName, expiresAt, status }
// 不做持久化：报表可由台账随时重新导出，任务本身无长期价值；下载链接 30 分钟过期。
const exportTasks = new Map();

// 一次性归一化历史日志的操作人归属：早期版本没有 operatorType 字段，选手自助操作被 role 兜底写成了 admin。
// 判定依据是权威且向后兼容的：日志的 adminId 命中注册用户 → 当时就是用户本人在操作。
(function normalizeOperationLogOwners() {
  const userIds = new Set(users.map(u => u.id).filter(Boolean));
  let changed = 0;
  for (const l of operationLogs) {
    if (!l || l.operatorType) continue;              // 已有显式标记，不覆盖
    if (!l.adminId || !userIds.has(l.adminId)) continue; // 管理员 / 认证事件不动
    l.operatorType = 'user';
    l.role = 'user';
    l.isSuperAdmin = false;
    l.channel = playerChannelOf(l.ua || '');
    changed++;
  }
  if (changed) {
    console.log(`[i] 操作日志归属归一化：${changed} 条选手自助操作由「管理员」修正为「用户本人」`);
    saveJSON(OPERATION_LOG_FILE, operationLogs);
  }
})();

// 当前请求上下文（每次 API 调用开始时写入，供操作日志记录客户端 IP / UA / 访问方式）
let currentReq = null;
// 请求作用域存储：将每条 HTTP 请求的 req 绑定到其异步执行上下文，
// 避免并发请求互相覆盖全局变量导致的“操作日志 IP 串号”问题。
const reqCtx = new AsyncLocalStorage();

// 规范化客户端 IP：剥离 IPv4 映射前缀（::ffff:1.2.3.4 → 1.2.3.4），
// 回环地址 ::1 归一为 127.0.0.1，便于审计阅读。
function normalizeClientIp(ip) {
  if (!ip) return '';
  if (ip.indexOf('::ffff:') === 0) ip = ip.slice(7);
  if (ip === '::1' || ip === '::') return '127.0.0.1';
  return ip;
}

// 从请求中提取客户端 IP（兼容反向代理 X-Forwarded-For）
function clientIpOf(reqOverride) {
  const req = reqOverride || (reqCtx.getStore() && reqCtx.getStore().req) || currentReq;
  if (!req) return '';
  const xff = req.headers && (req.headers['x-forwarded-for'] || req.headers['X-Forwarded-For']);
  if (xff) return normalizeClientIp(String(xff).split(',')[0].trim());
  return normalizeClientIp((req.socket && req.socket.remoteAddress) || '');
}

// 访问方式：管理后台网页端
function accessChannelOf(reqOverride) {
  const req = reqOverride || (reqCtx.getStore() && reqCtx.getStore().req) || currentReq;
  const ua = (req && req.headers && (req.headers['user-agent'] || '')) || '';
  if (/Mobile|Android|iPhone|iPad|iPod/i.test(ua)) return '管理后台(移动端)';
  return '管理后台(Web)';
}

// 访问方式：选手自助操作（选手端网页 / 微信小程序），按 UA 区分
function playerChannelOf(ua) {
  if (/MicroMessenger/i.test(ua || '')) return '选手端(小程序)';
  if (/Mobile|Android|iPhone|iPad|iPod/i.test(ua || '')) return '选手端(移动端)';
  return '选手端(Web)';
}

// 操作人类型：users 数组内的对象 = 选手本人；其余为管理员。
// 选手自助操作（改账号名 / 换绑手机邮箱 / 充值 / 兑换等）此前被默认 role 兜底写成「管理员」，审计语义错误。
function isUserOperator(op) {
  if (!op) return false;
  if (users.includes(op)) return true;
  return op.memberNo !== undefined && !op.role;
}

// 汇总当前请求的操作人网络信息（IP / UA / 访问方式），优先取自请求作用域
function currentReqInfo() {
  const store = reqCtx.getStore();
  const req = (store && store.req) || currentReq;
  const ua = (req && req.headers && (req.headers['user-agent'] || '')) || '';
  return { ip: clientIpOf(req), ua, channel: accessChannelOf(req) };
}

// 写一条操作日志（operator 可为管理员或选手本人，按 operatorType 区分审计语义）
function logOperation(operator, action, details = {}) {
  if (!operator) return;
  const userOp = isUserOperator(operator);
  const meta = currentReqInfo();
  operationLogs.unshift({
    id: genId('op'),
    ts: new Date().toISOString(),
    adminId: operator.id,
    adminUsername: operator.username || operator.nickname || '-',
    role: userOp ? 'user' : (operator.role || 'admin'),
    operatorType: userOp ? 'user' : 'admin',
    isSuperAdmin: userOp ? false : !!operator.isSuperAdmin,
    action,         // 'recharge' / 'issue_ticket' / 'disable_user' / 'enable_user' / 'delete_user' / 'create_tournament' 等
    targetUser: details.targetUser || null, // { id, nickname, memberNo } 或 null
    details: details.context || '',         // 自由文本
    meta: details.meta || null,             // 附加结构化数据
    storeId: details.storeId || null,       // 门店作用域（多门店：店长仅看本店操作日志）
    ip: meta.ip,                             // 操作人客户端 IP（请求作用域，准确记录访问源）
    ua: meta.ua,
    channel: userOp ? playerChannelOf(meta.ua) : meta.channel, // 访问方式（管理后台 / 选手端 Web·移动端·小程序）
  });
  // 操作日志不做条数截断：全部保留，供审计与回溯
  saveJSON(OPERATION_LOG_FILE, operationLogs);
}

function logAuthEvent(action, username, detail) {
  const meta = currentReqInfo();
  operationLogs.unshift({
    id: genId('op'),
    ts: new Date().toISOString(),
    adminId: null,
    adminUsername: username || '-',
    role: '-',
    operatorType: 'auth',
    isSuperAdmin: false,
    action,
    targetUser: null,
    details: detail || '',
    meta: { auth: true },
    ip: meta.ip,
    ua: meta.ua,
    channel: meta.channel,
  });
  saveJSON(OPERATION_LOG_FILE, operationLogs);
}

// 按比赛 ID 取比赛名（供操作日志文案使用；找不到时回退显示 ID）
function tournamentNameById(tid) {
  const t = tournaments.find(x => x.id === tid);
  return t && t.name ? t.name : (tid || '-');
}

// ─── 密码安全 & 会话 ───

function hashPassword(pwd) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(pwd), salt, 64).toString('hex');
  return salt + ':' + hash;
}

function verifyPassword(pwd, stored) {
  try {
    const [salt, hash] = String(stored).split(':');
    const calc = crypto.scryptSync(String(pwd), salt, 64).toString('hex');
    return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(calc, 'hex'));
  } catch (e) {
    return false;
  }
}

function genToken() {
  return crypto.randomBytes(24).toString('hex');
}

function genId(prefix) {
  return prefix + '_' + Date.now().toString(36) + '_' + Math.random().toString(36).substr(2, 8);
}

// 生成下一个会员编号（从 1 开始递增，格式化为 7 位：0000001）
function nextMemberNo() {
  const maxNo = users.reduce((m, u) => {
    const n = parseInt(u.memberNo, 10);
    return !isNaN(n) && n > m ? n : m;
  }, 0);
  return maxNo + 1;
}

function formatMemberNo(n) {
  return String(n).padStart(7, '0');
}

// 段位：慈善鱼宝→上钩呆鱼→避饵醒鱼→寻鱼钓手→收网渔枭→瀚海渔魁→钓尽沧海
// 门槛再次下调（0/20/60/150/300/600/1200），适配「段位按赛季积分计算」的口径（单赛季积分少于终身累计）。
const TIERS = [
  { key: 'fish_buddy',  name: '慈善鱼宝', min: 0, max: 19, color: '#9CA3AF', icon: '🐟', range: '0 - 19 分', desc: '主动投喂筹码，全场最受欢迎的送筹者' },
  { key: 'fish_hooked', name: '上钩呆鱼', min: 20, max: 59, color: '#4DD0E1', icon: '🐠', range: '20 - 59 分', desc: '很容易被对手设圈套，一钓就中' },
  { key: 'fish_awake',  name: '避饵醒鱼', min: 60, max: 149, color: '#81C784', icon: '🐡', range: '60 - 149 分', desc: '能躲开大部分陷阱，不再无脑送钱' },
  { key: 'angler',      name: '寻鱼钓手', min: 150, max: 299, color: '#42A5F5', icon: '🎣', range: '150 - 299 分', desc: '可以精准识别桌上哪些玩家是鱼' },
  { key: 'harvester',   name: '收网渔枭', min: 300, max: 599, color: '#5E35B1', icon: '🪝', range: '300 - 599 分', desc: '耐心布局，时机一到果断收割渔获' },
  { key: 'sea_master',  name: '瀚海渔魁', min: 600, max: 1199, color: '#7E57C2', icon: '⚓', range: '600 - 1,199 分', desc: '收放自如，渔而不骄，很少失手' },
  { key: 'legend',      name: '钓尽沧海', min: 1200, max: Infinity, color: '#FF8F00', icon: '🌊', range: '1,200 分以上', desc: '人心为饵，筹码为网，无鱼可逃' },
];

// 计算积分对应的段位（含下一段位、进度）
function computeTier(points) {
  const p = Number(points) || 0;
  for (let i = 0; i < TIERS.length; i++) {
    const t = TIERS[i];
    if (p >= t.min && p <= t.max) {
      const next = TIERS[i + 1] || null;
      const progress = next ? Math.min(100, Math.round(((p - t.min) / (next.min - t.min)) * 100)) : 100;
      return {
        tierKey: t.key,
        tierName: t.name,
        tierIcon: t.icon,
        tierColor: t.color,
        points: p,
        nextTierName: next ? next.name : null,
        progressToNext: progress,
        nextTierMin: next ? next.min : null,
      };
    }
  }
  // 不应到达
  const last = TIERS[TIERS.length - 1];
  return { tierKey: last.key, tierName: last.name, tierIcon: last.icon, tierColor: last.color, points: p, nextTierName: null, progressToNext: 100, nextTierMin: null };
}

// ─── 各榜单的独立「称号 / 段位」阶梯 ───
// 积分榜沿用水族阶梯（TIERS）；胜率 / 进圈 / 参赛 / 独立榜单各自一套，主题贴近竞技赛事
// （牌型强度 / 钱圈 / 牌桌资历），与积分段位互不影响。管理后台可逐个榜单改写。
const BOARD_TIER_LADDER = {
  // 胜率榜：按 冠军率（%）—— 竞技趣称，由弱到强递进（9 人桌平均胜率约 11%）
  winrate: [
    { key: 'railbird',    name: '围观群众', min: 0,  max: 0,     color: '#9CA3AF', icon: '👀', desc: '站在栏杆外看别人赢钱' },
    { key: 'small_blind', name: '小盲学徒', min: 1,  max: 3,     color: '#8D9CB5', icon: '🪙', desc: '偶尔赢一手，还在交学费' },
    { key: 'flop_fun',    name: '翻牌赌徒', min: 4,  max: 7,     color: '#4DD0E1', icon: '🎲', desc: '见牌就追，心跳比筹码涨得快' },
    { key: 'equity',      name: '潜力股', min: 8,  max: 11,    color: '#4DB6AC', icon: '📈', desc: '已摸到平均线，上升空间很大' },
    { key: 'value_bet',   name: '价值下注手', min: 12, max: 16,  color: '#81C784', icon: '💪', desc: '该下注时绝不含糊' },
    { key: 'river_killer', name: '河牌刺客', min: 17, max: 22,  color: '#42A5F5', icon: '🗡️', desc: '最后一弱牌总能收割你' },
    { key: 'allin_manic', name: '全下狂魔', min: 23, max: 29,   color: '#7E57C2', icon: '🔥', desc: '推筹码比翻牌还快' },
    { key: 'table_boss',  name: '桌上霸王', min: 30, max: 39,  color: '#5E35B1', icon: '😤', desc: '坐在哪桌，哪桌就抖三抖' },
    { key: 'dice_god',    name: '赌桌之神', min: 40, max: Infinity, color: '#FF8F00', icon: '🎰', desc: '概率在你面前只是参考' },
  ],
  // 进圈榜：按 进入奖励圈的次数 —— 门槛与积分榜一致（0/20/60/150/300/600/1200 次）
  cashes: [
    { key: 'no_cash',       name: '空手离场', min: 0,   max: 19,      color: '#9CA3AF', icon: '🪙', desc: '还没摸到钱圈的边' },
    { key: 'first_cash',    name: '初入钱圈', min: 20,  max: 59,      color: '#8D9CB5', icon: '💵', desc: '第一次把筹码带出牌桌' },
    { key: 'regular_cash',  name: '圈内常客', min: 60,  max: 149,     color: '#4DD0E1', icon: '💰', desc: '进圈已是家常便饭' },
    { key: 'bounty_hunter', name: '奖金猎人', min: 150, max: 299,     color: '#4DB6AC', icon: '🏹', desc: '专盯奖池，出手就有' },
    { key: 'steady',        name: '稳定收割', min: 300, max: 599,     color: '#42A5F5', icon: '🎯', desc: '节奏极稳，圈圈不落' },
    { key: 'cash_king',     name: '钱圈霸主', min: 600, max: 1199,    color: '#7E57C2', icon: '👑', desc: '钱圈就是你的后花园' },
    { key: 'legend_cash',   name: '传奇收割者', min: 1200, max: Infinity, color: '#FF8F00', icon: '🌟', desc: '把进圈变成了本能' },
  ],
  // 参赛榜：按 参赛场次 —— 门槛与积分榜一致（0/20/60/150/300/600/1200 场），「牌桌资历」递进
  participations: [
    { key: 'rookie',      name: '新手上桌', min: 0,   max: 19,      color: '#9CA3AF', icon: '🪑', desc: '刚坐下，还在熟悉牌桌' },
    { key: 'entrant',     name: '入场常客', min: 20,  max: 59,      color: '#8D9CB5', icon: '🎟️', desc: '开始固定出现在赛场上' },
    { key: 'familiar',    name: '桌边熟面', min: 60,  max: 149,     color: '#4DD0E1', icon: '🃏', desc: '牌桌上总能见到你' },
    { key: 'seasoned',    name: '牌桌熟手', min: 150, max: 299,     color: '#4DB6AC', icon: '♠️', desc: '每一手都比新人沉得住气' },
    { key: 'night_shift', name: '夜场常驻', min: 300, max: 599,     color: '#42A5F5', icon: '🌙', desc: '夜场的主力常驻' },
    { key: 'veteran',     name: '镇场老将', min: 600, max: 1199,    color: '#7E57C2', icon: '🏛️', desc: '新人上桌先看你的脸色' },
    { key: 'living_legend', name: '传奇牌手', min: 1200, max: Infinity, color: '#FF8F00', icon: '💎', desc: '俱乐部活着的招牌' },
  ],
  // 大师赛榜：只按「大师赛」赛事产出的大师分评级（门槛与其它榜一致 0/20/60/150/300/600/1200 分），
  // 主题走「大师赛晋级之路」——与通用独立榜单的青铜/白银/黄金阶梯区分开，避免看错榜。
  [MASTER_BOARD_ID]: [
    { key: 'm_challenger', name: '候补挑战者', min: 0,   max: 19,      color: '#9CA3AF', icon: '🎫', desc: '拿到大师赛门票，还没坐进正赛' },
    { key: 'm_rookie',     name: '正赛新秀',   min: 20,  max: 59,      color: '#8D9CB5', icon: '🃏', desc: '第一次在大师赛拿下分数' },
    { key: 'm_regular',    name: '圈内好手',   min: 60,  max: 149,     color: '#4DD0E1', icon: '💰', desc: '大师赛进圈已是常态' },
    { key: 'm_finalist',   name: '决赛桌常客', min: 150, max: 299,     color: '#4DB6AC', icon: '🎯', desc: '稳定打进大师赛决赛桌' },
    { key: 'm_contender',  name: '夺冠热门',   min: 300, max: 599,     color: '#42A5F5', icon: '🔥', desc: '每场都被视为冠军候选' },
    { key: 'm_candidate',  name: '大师候选人', min: 600, max: 1199,    color: '#7E57C2', icon: '👑', desc: '只差一步即可加冕' },
    { key: 'm_master',     name: '传奇大师',   min: 1200, max: Infinity, color: '#FF8F00', icon: '🏆', desc: '俱乐部大师赛的门面' },
  ],
};
// 独立榜单（自定义积分）的默认阶梯：门槛与积分榜一致（0/20/60/150/300/600/1200 分）；管理员可在「榜单说明」里完全改写
const CUSTOM_SCORE_TIER_LADDER = [
  { key: 'trainee',   name: '见习牌手', min: 0,    max: 19,          color: '#9CA3AF', icon: '🂠', desc: '刚坐上牌桌的新面孔' },
  { key: 'bronze',    name: '青铜牌手', min: 20,   max: 59,          color: '#8D9CB5', icon: '🥉', desc: '开始被人记住名字' },
  { key: 'silver',    name: '白银牌手', min: 60,   max: 149,         color: '#4DD0E1', icon: '🥈', desc: '稳定的中坚力量' },
  { key: 'gold',      name: '黄金牌手', min: 150,  max: 299,         color: '#4DB6AC', icon: '🥇', desc: '榜上有名的好手' },
  { key: 'platinum',  name: '铂金牌手', min: 300,  max: 599,         color: '#42A5F5', icon: '💠', desc: '场上公认的强手' },
  { key: 'diamond',   name: '钻石牌手', min: 600,  max: 1199,        color: '#7E57C2', icon: '💎', desc: '极少失手的顶尖牌手' },
  { key: 'master',    name: '大师牌手', min: 1200, max: Infinity,    color: '#FF8F00', icon: '👑', desc: '本榜最高的称号' },
];
// 取某榜单的称号阶梯（管理员在 boardGuides 里自定义过则优先用自定的）
function boardTiersOf(boardId) {
  const custom = (serverConfig.boardGuides || {})[boardId];
  if (custom && Array.isArray(custom.tiers) && custom.tiers.length) {
    return custom.tiers
      .filter(t => t && String(t.name || '').trim())
      .map(t => ({
        key: 'c_' + String(t.name), name: String(t.name).trim().slice(0, 20), min: Math.max(0, parseInt(t.min, 10) || 0),
        color: /^#[0-9a-fA-F]{3,8}$/.test(String(t.color || '')) ? t.color : '#7E57C2',
        icon: String(t.icon || '🏅').slice(0, 4), desc: String(t.desc || '').trim().slice(0, 80), range: '',
      }))
      .sort((a, b) => a.min - b.min)
      .map((t, i, arr) => ({ ...t, max: arr[i + 1] ? arr[i + 1].min - 1 : Infinity }));
  }
  if (boardId === 'points') {
    return TIERS.map(t => ({ key: t.key, name: t.name, min: t.min, max: t.max, color: t.color, icon: t.icon, desc: t.desc, range: t.range }));
  }
  if (BOARD_TIER_LADDER[boardId]) return BOARD_TIER_LADDER[boardId];
  return CUSTOM_SCORE_TIER_LADDER;   // 独立榜单（自定义积分）默认阶梯
}
// 按榜单自身指标计算称号（与积分段位互不影响）
// 判定用「最后一个 min ≤ 值」的档：胜率是小数（如 11.1%），用 max 比较会漏档
function computeBoardTier(boardId, value) {
  const v = Number(value) || 0;
  const arr = boardTiersOf(boardId);
  let idx = 0;
  for (let i = 0; i < arr.length; i++) { if (v >= arr[i].min) idx = i; }
  const t = arr[idx] || { key: 'na', name: '—', icon: '', color: '#888', min: 0 };
  const next = arr[idx + 1] || null;
  const span = next ? (next.min - t.min) : 0;
  const progress = next && span > 0 ? Math.min(100, Math.round(((v - t.min) / span) * 100)) : 100;
  return {
    tierKey: t.key, tierName: t.name, tierIcon: t.icon, tierColor: t.color,
    board: boardId, min: t.min, nextTierName: next ? next.name : null, nextTierMin: next ? next.min : null,
    progressToNext: progress,
  };
}
// 阶梯展示用的 range 文案（胜率带 %、次数带 次 / 场、积分带 分）
function boardTierRangeText(boardId, t) {
  const u = boardId === 'winrate' ? '%' : (boardId === 'cashes' ? ' 次' : (boardId === 'participations' ? ' 场' : ' 分'));
  if (t.max === Infinity) return `${t.min}+${u}`;
  if (t.max === t.min) return `${t.min}${u}`;
  return `${t.min} - ${t.max}${u}`;
}

// 榜单说明：内置榜（积分 / 胜率 / 进圈 / 参赛）给出各自口径的默认文案；
// 自定义积分榜（独立榜单）由管理员自行编写（此处只给一段通用兜底）。
function builtinBoardGuideIntro(boardId, boardName) {
  if (boardId === 'points') {
    return '段位按所选赛季的**奖励积分**评定（每个赛季重新评级）：在比赛中进入奖励圈即可按奖励圈设置获得积分，积分同时决定你在「积分榜」上的位置。段位只影响称号与展示，不影响任何资产。';
  }
  if (boardId === 'winrate') {
    return '**胜率 = 冠军场次 ÷ 参赛场次**，称号按竞技**实力档位**递进（9 人桌平均约 11%）。';
  }
  if (boardId === 'cashes') {
    return '**进圈 = 进入奖励圈的场次**，称号按**钱圈进阶**递进。';
  }
  if (boardId === 'participations') {
    return '**参赛 = 赛季内总参赛场次**，称号按**牌桌资历**递进。';
  }
  if (boardId === MASTER_BOARD_ID) {
    return '**大师赛榜只统计「大师赛」这一种赛事**（后台建赛时类型选「🎖 大师赛」）：赛季大师赛分 / 赛季参赛 / 赛季进圈 / 赛季冠军 + 总参赛 / 总进圈 / 总冠军 / 总积分，全部按大师赛场次单独计算，与日赛、周赛、月赛、冠军赛、邀请赛、娱乐赛都无关。' +
      '**大师分的取数顺序**：① 大师赛奖励表里的「🎖 大师分」列 → ② 名字含「大师」的自定义积分列 → ③ 该场全部自定义积分合计 → ④ 该场内积分；只有大师赛能产出大师分，其它赛事结算不会发放。' +
      '**称号只按大师赛累计分评定**（候补挑战者 → 正赛新秀 → 圈内好手 → 决赛桌常客 → 夺冠热门 → 大师候选人 → 传奇大师），与「积分榜」的账户段位互不影响；**胜率 / 进圈 / 参赛** 三个维度榜则统计**全部赛事**（含大师赛）的数据。';
  }
  return `「${boardName || '该榜单'}」为**独立榜单**：由赛事名次奖励发放，**不占资产、不影响段位**。`;
}
// 返回某榜单的说明（已配置优先；否则内置默认）。tiers 恒为本榜自己的称号阶梯。
function boardGuideOf(boardId) {
  const custom = (serverConfig.boardGuides || {})[boardId];
  const isMetric = !!RANK_METRIC_BOARDS[boardId];
  const st = scoreTypeById(boardId, { includeArchived: true });
  const boardName = boardId === 'points' ? '积分'
    : (isMetric ? RANK_METRIC_BOARDS[boardId].name
      : (boardId === MASTER_BOARD_ID ? MASTER_BOARD_NAME : (st ? st.name : '自定义积分')));
  const own = boardTiersOf(boardId).map(t => ({
    icon: t.icon, name: t.name, min: t.min, color: t.color,
    range: t.range || boardTierRangeText(boardId, t), desc: t.desc || '',
  }));
  const fallbackIntro = builtinBoardGuideIntro(boardId, boardName);
  if (!custom || typeof custom !== 'object') {
    return { source: 'builtin', intro: fallbackIntro, tiers: own, tiersAreRanking: true };
  }
  // 管理端自定义：称号门槛优先用自定的；文案留空则回退内置
  const tiers = Array.isArray(custom.tiers) && custom.tiers.length
    ? boardTiersOf(boardId).map(t => ({ icon: t.icon, name: t.name, min: t.min, color: t.color, range: boardTierRangeText(boardId, t), desc: t.desc || '' }))
    : own;
  return {
    source: 'custom',
    intro: String(custom.intro || '').trim() ? String(custom.intro).slice(0, 1200) : fallbackIntro,
    tiers,
    tiersAreRanking: true,
  };
}

function findUserByToken(token) {
  if (!token) return null;
  return users.find(u => u.token === token) || null;
}

// 被禁用的账号禁止一切选手侧操作（登录 / 查询 / 报名 / 退赛 / Rebuy / Addon / 扫码确认）
function isDisabled(user) {
  return !!(user && user.disabled);
}

function findUserByPhone(phone) {
  return users.find(u => u.phone === String(phone).trim()) || null;
}

function findUserByEmail(email) {
  const e = String(email || '').trim().toLowerCase();
  if (!e) return null; // 空邮箱不参与匹配（否则未绑定邮箱的账号会互相误判为「邮箱已注册」）
  return users.find(u => (u.email || '').toLowerCase() === e) || null;
}

function findUserByUsername(username) {
  const un = String(username || '').trim();
  return users.find(u => (u.username || '') === un) || null;
}

// 账号登录：仅允许 手机号 / 用户名 / 邮箱 三种身份，禁用昵称登录（玩家昵称可重名，作展示名不作登录凭证）
// 用户名区分大小写；手机号/邮箱不区分大小写（手机号本身无大小写，邮箱标准按小写比对）。
function findUserByAccount(account) {
  const acc = String(account || '').trim();
  return users.find(u =>
    u.phone === acc || u.username === acc || (u.email || '').toLowerCase() === acc.toLowerCase()
  ) || null;
}

// 去除敏感字段的用户信息
// scope: { storeId } 时返回「店长视图」——隐藏跨店资产映射，仅暴露指定门店的隔离资产（余额/门票）
// 与全局通用资产（周票/月票/冠军卡/邀请函，用于到店核销）。超管无 scope 时返回完整 storeAssets。
function publicUser(u, scope) {
  const { passwordHash, token, ...pub } = u;
  pub.transactionCount = (u.transactions || []).length;
  pub.memberNo = u.memberNo || 0;
  pub.memberNoFormatted = formatMemberNo(u.memberNo || 0);
  pub.avatar = u.avatar || '';
  pub.championCards = u.championCards || 0;
  pub.nickname = u.nickname || '';
  pub.phone = u.phone || '';
  pub.balance = u.balance || 0;
  pub.tickets = u.tickets || 0;
  pub.monthlyTickets = u.monthlyTickets || 0;
  pub.weekTicket = u.weekTicket || 0;            // 全局周票（不绑定门店）
  // 当前生效的免票赛事类型：供 web / 小程序报名弹窗与服务端同口径展示（不含三类硬门槛赛事）
  pub.whitelistFreeTypes = whitelistFreeTypesFor(u.id);
  // 自定义积分（大师积分等）：赛季 + 终身双口径，供「我的」与档案展示；类型清单由 /api/config 下发
  pub.scoreTypes = scoreTypesList();
  pub.scoreView = memberScoresView(u);
  pub.storeAssets = u.storeAssets || {};         // 门店隔离资产 { [storeId]: { balance, ticket } }
  pub.storeId = u.storeId || MAIN_STORE_ID;      // 注册归属门店
  // 店长视图：屏蔽跨店资产映射，仅暴露其本店隔离资产 + 全局通用资产（用于核销）
  if (scope && scope.storeId) {
    pub.storeAssets = {};
    pub.storeView = {
      storeId: scope.storeId,
      storeName: storeNameById(scope.storeId),
      balance: getStoreBalance(u, scope.storeId),
      ticket: getStoreTicket(u, scope.storeId),
    };
    // 顶层 balance/tickets 同步为该门店隔离值，使现有后台列表列直接显示本店数据（跨店隐私已屏蔽）
    pub.balance = pub.storeView.balance;
    pub.tickets = pub.storeView.ticket;
    pub.storeId = scope.storeId;
    // 流水同样按门店隔离：店长只能看到「发生在本店」的流水。
    // 公共数据（周票 / 月票 / 冠军卡 / 邀请函 / 积分）不按门店切分，其数量与统计仍完整可见，
    // 供本店核销与会员档案展示；但「别店的资金与门票流水」绝不出现在本店视图里。
    pub.transactions = (u.transactions || []).filter(tx => (tx.storeId || MAIN_STORE_ID) === scope.storeId);
    pub.transactionCount = pub.transactions.length;
  }
  // 门店隔离资产「带门店名」列表视图：供选手端 / 小程序直接渲染多分店资产，避免再拉门店字典。
  // 选手端 / 超管：列出全部启用门店（含资产为 0 的）；店长视图只含其本店一条。
  pub.storeAssetList = (() => {
    // 店长/指定门店视图：只暴露该门店
    if (scope && scope.storeId) {
      return [{ storeId: scope.storeId, storeName: storeNameById(scope.storeId), balance: pub.storeView.balance, ticket: pub.storeView.ticket, isMain: scope.storeId === MAIN_STORE_ID }];
    }
    // 多门店：列出「全部门店」（含该店资产为 0 的），主店在前。
    // 「用户 × 门店」是完整资产维度——只列非零门店会让新注册用户看不到任何门店、
    // 也让前端无法渲染门店切换与「各店资产」；服务端依旧不预生成记录（查不到即 0）。
    const list = stores.filter(s => s.status !== 'disabled'
      || getStoreBalance(u, s.id) !== 0 || getStoreTicket(u, s.id) !== 0);
    const ordered = list.slice().sort((a, b) => (b.isMain ? 1 : 0) - (a.isMain ? 1 : 0));
    return ordered.map(s => ({
      storeId: s.id,
      storeName: s.name,
      balance: getStoreBalance(u, s.id),
      ticket: getStoreTicket(u, s.id),
      isMain: !!s.isMain,
    }));
  })();
  pub.totalRecharge = u.totalRecharge || 0;
  pub.createdAt = u.createdAt || '';
  pub.disabled = !!u.disabled;
  pub.lastLoginAt = u.lastLoginAt || ''; // 会员管理活跃用户统计
  pub.email = u.email || '';
  pub.emailVerified = !!u.emailVerified;
  pub.emailNotify = u.emailNotify || { balanceConsume: false, subscribeFreq: 'none' };

  pub.username = u.username || '';
  pub.usernameChanged = !!u.usernameChanged;   // 账号名是否已修改过（仅允许修改一次）
  pub.phoneVerified = !!u.phoneVerified;  pub.invitations = Array.isArray(u.invitations) ? u.invitations : [];
  // 统计数据（从 history 计算，避免冗余存储）
  const history = u.history || [];
  const v = memberPointsView(u);
  const _seasonStats = seasonStatsOf(u, v.seasonId);
  pub.stats = {
    participations: history.length,
    cashes: history.filter(h => h.cashed).length,
    wins: history.filter(h => h.position === 1).length,
    points: v.lifetimePoints,        // 累计积分（终身）
    seasonPoints: v.seasonPoints,    // 本赛季积分
    // 双口径统计：season = 本赛季（默认展示赛季）｜ lifetime = 全部累计
    season: Object.assign({}, _seasonStats, { name: v.seasonName }),
    lifetime: statsOf(history),
  };
  pub.tier = computeTier(v.seasonPoints); // 段位按赛季评级（无赛季配置时=终身累计）
  pub.seasonId = v.seasonId;
  pub.seasonName = v.seasonName;
  pub.seasonStartAt = v.seasonStartAt;
  pub.seasonEndAt = v.seasonEndAt;
  return pub;
}

// 管理员操作后回传的用户快照：店长按本店作用域返回（不泄露跨店资产与流水），超管/系统返回完整视图。
// 所有「管理员写操作顺带返回用户对象」的地方都必须走这里，否则响应体里会带上该用户全部门店的资产与流水。
function adminScopedUser(me, user) {
  const sid = me ? resolveScopeStore(me, '') : null;
  return publicUser(user, sid ? { storeId: sid } : null);
}

// 仅暴露：头像、昵称、编号、段位与战绩统计；隐藏邮箱 / 手机号 / 账号名称 / 余额 / 门票等敏感信息
function publicProfile(u) {
  const history = u.history || [];
  const v = memberPointsView(u);
  return {
    id: u.id,
    memberNo: u.memberNo || 0,
    memberNoFormatted: formatMemberNo(u.memberNo || 0),
    nickname: u.nickname || '',
    avatar: u.avatar || '',
    championCards: u.championCards || 0,
    stats: {
      participations: history.length,
      cashes: history.filter(h => h.cashed).length,
      wins: history.filter(h => h.position === 1).length,
      runnerUps: history.filter(h => h.position === 2).length,
      thirds: history.filter(h => h.position === 3).length,
      points: v.lifetimePoints,        // 累计积分（终身）
      seasonPoints: v.seasonPoints,    // 本赛季积分
      // 双口径统计：season = 本赛季（默认展示赛季）｜ lifetime = 全部累计
      season: Object.assign({}, seasonStatsOf(u, v.seasonId), { name: v.seasonName }),
      lifetime: statsOf(history),
    },
    tier: computeTier(v.seasonPoints), // 段位按赛季评级（无赛季配置时=终身累计）
    seasonId: v.seasonId,
    seasonName: v.seasonName,
    seasonStartAt: v.seasonStartAt,
    seasonEndAt: v.seasonEndAt,
  };
}

function saveUsers() {
  _userByIdCache = null;   // 用户集合可能已变（新增 / 删除 / 改资料）→ 索引缓存失效
  _respCache.clear();  // 资产 / 战绩变化会影响榜单 → 榜单短缓存立即失效，保证读到最新
  saveJSON(USERS_FILE, users);
}

function saveAdmin() {
  saveJSON(ADMIN_FILE, admins);
}

// 管理员 token 鉴权：校验请求头 x-admin-token（任一管理员 token 均可；被禁用管理员返回 null 拒绝）
function requireAdmin(req) {
  const token = String(req.headers['x-admin-token'] || '').trim();
  if (!token) return null;
  const admin = admins.find(a => a.token === token) || null;
  if (admin && admin.disabled) return null; // 被禁用管理员无法使用任何管理功能
  return admin;
}

// ───────────────────────────────────────────────────────────
// 多门店（分店）资产模型
// 设计：
//  - 用户账号全局唯一（一个手机号一个账号），资产分两层：
//    1) 门店隔离资产 storeAssets[storeId] = { balance, ticket }：门店余额 + 门店门票，仅本店可用
//       —— 主店沿用用户顶层 balance/tickets（向后兼容单店部署），其余门店走 storeAssets 映射
//    2) 全局通用资产（留在用户顶层，不绑定门店）：weekTicket(周票)/monthlyTickets(月票)/invitations(邀请函)/championCards(冠军卡)
//  - 赛事绑定举办门店 storeId；奖励圈门票直接发放到「赛事举办门店」的用户门店门票
//  - 分店管理员(role='storeadmin')只能访问其 storeIds 内的门店；超级管理员无限制
// ───────────────────────────────────────────────────────────
const ASSET_TYPE = {
  STORE_BALANCE: 'STORE_BALANCE',       // 门店余额（隔离）
  STORE_TICKET: 'STORE_TICKET',         // 门店门票（隔离）
  GLOBAL_WEEK_TICKET: 'GLOBAL_WEEK_TICKET',   // 周票（通用）
  GLOBAL_MONTH_TICKET: 'GLOBAL_MONTH_TICKET', // 月票（通用）
  GLOBAL_INVITATION: 'GLOBAL_INVITATION',     // 邀请函（通用）
  GLOBAL_CHAMPION_CARD: 'GLOBAL_CHAMPION_CARD', // 冠军卡（通用）
};

// 门店隔离资产读写：主店直接读写用户顶层 balance/tickets（向后兼容单店部署）；
// 其余门店读写 storeAssets[storeId] = { balance, ticket }
function getStoreBalance(u, storeId) {
  if (!storeId || storeId === MAIN_STORE_ID) return Number(u.balance) || 0;
  const e = (u.storeAssets && u.storeAssets[storeId]) || {};
  return Number(e.balance) || 0;
}
function getStoreTicket(u, storeId) {
  if (!storeId || storeId === MAIN_STORE_ID) return Number(u.tickets) || 0;
  const e = (u.storeAssets && u.storeAssets[storeId]) || {};
  return Number(e.ticket) || 0;
}
function addStoreBalance(u, storeId, amt) {
  if (!storeId || storeId === MAIN_STORE_ID) {
    u.balance = Math.round(((Number(u.balance) || 0) + (Number(amt) || 0)) * 100) / 100;
  } else {
    if (!u.storeAssets) u.storeAssets = {};
    if (!u.storeAssets[storeId]) u.storeAssets[storeId] = { balance: 0, ticket: 0 };
    const e = u.storeAssets[storeId];
    e.balance = Math.round(((Number(e.balance) || 0) + (Number(amt) || 0)) * 100) / 100;
  }
}
function addStoreTicket(u, storeId, n) {
  if (!storeId || storeId === MAIN_STORE_ID) {
    u.tickets = Math.max(0, (Number(u.tickets) || 0) + (Number(n) || 0));
  } else {
    if (!u.storeAssets) u.storeAssets = {};
    if (!u.storeAssets[storeId]) u.storeAssets[storeId] = { balance: 0, ticket: 0 };
    const e = u.storeAssets[storeId];
    e.ticket = Math.max(0, (Number(e.ticket) || 0) + (Number(n) || 0));
  }
}

// 门店管理员权限
function isStoreAdmin(a) { return !!(a && a.role === 'storeadmin'); }
function adminStoreIds(a) {
  if (!a) return [];
  if (a.isSuperAdmin || a.role === 'superadmin' || a.role === 'owner') return []; // 超管 = 全部门店
  return Array.isArray(a.storeIds) ? a.storeIds : [];
}
function canAccessStore(me, storeId) {
  if (!me) return false;
  if (me.isSuperAdmin || me.role === 'superadmin' || me.role === 'owner') return true;
  if (isStoreAdmin(me)) return adminStoreIds(me).indexOf(storeId) >= 0;
  return false;
}
// 店长强制落本店；超管可指定任意店，缺省回主店
function resolveStoreId(me, storeId) {
  if (me && isStoreAdmin(me)) {
    const ids = adminStoreIds(me);
    if (storeId && ids.indexOf(storeId) >= 0) return storeId;
    return ids[0] || MAIN_STORE_ID;
  }
  return storeId || MAIN_STORE_ID;
}
// 读取端门店作用域解析：店长强制落其绑定门店（可指定其一）；超管透传指定门店（null = 全部）
function resolveScopeStore(me, storeIdParam) {
  if (!me) return null;
  if (isStoreAdmin(me)) {
    const ids = adminStoreIds(me);
    if (storeIdParam && ids.indexOf(storeIdParam) >= 0) return storeIdParam;
    return ids[0] || MAIN_STORE_ID;
  }
  return storeIdParam || null;
}
function storeNameById(id) {
  const s = stores.find(x => x.id === id);
  return s ? s.name : (id || '');
}
// 门店是否有效（存在且未停用）：所有「指定门店」的写操作都应先过这一关，避免把资产写到不存在的门店
function isActiveStore(id) {
  return stores.some(s => s.id === id && s.status !== 'disabled');
}
// 校验并归一化写操作的目标门店：店长强制落本店；超管指定门店须有效，未指定回主店
function resolveStoreIdStrict(me, storeId) {
  const sid = resolveStoreId(me, storeId);
  if (!isActiveStore(sid)) return null;
  return sid;
}
// 确保至少存在一个默认门店（单店部署即主店；多实例部署用 POKER_STORE_ID 指定）
// 注意：门店名称不再自动拼接「（总店）」后缀——由管理员自行命名区分（如「中心店」「城东店」）
function ensureStores() {
  if (!stores.some(s => s.id === MAIN_STORE_ID)) {
    stores.push({
      id: MAIN_STORE_ID,
      name: (serverConfig.clubName || '智竞俱乐部'),
      financeAccountId: 'FIN-' + MAIN_STORE_ID,
      status: 'active',
      isMain: !process.env.POKER_STORE_ID,
      createdAt: new Date().toISOString(),
    });
    try { saveJSON(STORES_FILE, stores); } catch (e) {}
  }
}

// ───────────────────────────────────────────────────────────
// 资产变动流水（统一台账）· 分层资产存储规范落地
//  · 所有资产变更写同一张流水：门店资产填 storeId，全局资产 storeId=null（与快照表分层一致）
//  · 字段：assetType / assetTypeCode / bizType / bizId / changeAmount / beforeAmount / afterAmount / remark / operator
//  · 只插入，不修改不删除（本文件不提供任何 update/delete 台账的函数）
//  · 幂等：同一 (bizType, bizId, assetType, storeId) 只落一条 —— 防重复充值 / 重复发奖 / 重复核销
//  · 报表与对账一律以本台账为准；资产快照字段（balance/tickets/…）仅用于页面展示
// ───────────────────────────────────────────────────────────
const BIZ_TYPE = {
  RECHARGE: 'recharge',          // 1 用户充值
  PURCHASE: 'purchase',          // 2 购买门票 / 通用票
  EVENT_REWARD: 'event_reward',  // 3 赛事奖励发放
  CONSUME: 'consume',            // 4 消费核销
  REFUND: 'refund',              // 5 退款回退
  MANUAL: 'manual',              // 6 后台手动调账
  ACTIVITY: 'activity',          // 7 活动发放
  SYSTEM: 'system',              // 系统兜底（历史迁移等）
};
const BIZ_TYPE_LABEL = {
  recharge: '用户充值', purchase: '购买门票', event_reward: '赛事奖励', consume: '消费核销',
  refund: '退款回退', manual: '后台调账', activity: '活动发放', system: '系统',
};
// 门店隔离资产（须填 storeId）与全局通用资产（storeId=null）的判定
function isStoreAssetType(t) { return t === ASSET_TYPE.STORE_BALANCE || t === ASSET_TYPE.STORE_TICKET; }
// 资产类型 → 对外数字枚举（与需求文档一致：1 门店余额 2 门店门票 3 周票 4 月票 5 邀请函 6 冠军卡）
function assetTypeCode(t) {
  return t === ASSET_TYPE.STORE_BALANCE ? 1
    : t === ASSET_TYPE.STORE_TICKET ? 2
      : t === ASSET_TYPE.GLOBAL_WEEK_TICKET ? 3
        : t === ASSET_TYPE.GLOBAL_MONTH_TICKET ? 4
          : t === ASSET_TYPE.GLOBAL_INVITATION ? 5
            : t === ASSET_TYPE.GLOBAL_CHAMPION_CARD ? 6 : 0;
}
function assetTypeLabel(t) {
  return t === ASSET_TYPE.STORE_BALANCE ? '门店余额'
    : t === ASSET_TYPE.STORE_TICKET ? '门店门票'
      : t === ASSET_TYPE.GLOBAL_WEEK_TICKET ? '周票'
        : t === ASSET_TYPE.GLOBAL_MONTH_TICKET ? '月票'
          : t === ASSET_TYPE.GLOBAL_INVITATION ? '邀请函'
            : t === ASSET_TYPE.GLOBAL_CHAMPION_CARD ? '冠军卡' : '资产';
}
// 数字枚举（1-5/6）或字符串常量 → 内部资产类型；非法返回 ''
function assetTypeFromInput(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s) return '';
  if (/^\d+$/.test(s)) {
    const map = { 1: ASSET_TYPE.STORE_BALANCE, 2: ASSET_TYPE.STORE_TICKET, 3: ASSET_TYPE.GLOBAL_WEEK_TICKET, 4: ASSET_TYPE.GLOBAL_MONTH_TICKET, 5: ASSET_TYPE.GLOBAL_INVITATION, 6: ASSET_TYPE.GLOBAL_CHAMPION_CARD };
    return map[Number(s)] || '';
  }
  return Object.values(ASSET_TYPE).indexOf(s) >= 0 ? s : '';
}
// 未使用邀请函数量（邀请函为数组，按未作废数量计入资产口径）
function countUnusedInvitations(u) {
  return (Array.isArray(u && u.invitations) ? u.invitations : []).filter(x => x && !x.used).length;
}

// ───────────────────────────────────────────────────────────
// /api/v1/asset 适配层（OpenAPI 3.0 对外契约）· 非破坏性，复用现有领域逻辑
//   · 鉴权：Authorization: Bearer {token}（用户端用 user token，后台用 admin token）
//   · 门店作用域：X-Shop-Id 请求头（店长强制落本店，超管可指定）
//   · 幂等：bizNo（消费 / 充值 / 调账 / 赛事奖励均复用既有幂等键）
//   · 统一返回：{ code, msg, data, requestId }
//   · 资产类型对外枚举（对齐文档）：SHOP_BALANCE/SHOP_TICKET/GLOBAL_WEEK_PASS/GLOBAL_MONTH_PASS/GLOBAL_INVITE
//   · 金额单位：元（与现有系统一致，不在适配层做 分↔元 换算，避免污染真实金额）
// ───────────────────────────────────────────────────────────
function v1ParseBearer(req) {
  const h = String(req.headers['authorization'] || req.headers['Authorization'] || '').trim();
  if (!h) return '';
  const m = h.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : h; // 容错：未带 Bearer 前缀的原始 token 也接受
}
// 用户端端点鉴权（Authorization 中的 user token）
function v1UserByToken(req) {
  const t = v1ParseBearer(req);
  return t ? findUserByToken(t) : null;
}
// 后台端点鉴权（Authorization 中的 admin token，被禁用管理员视为未登录）
function v1AdminByToken(req) {
  const t = v1ParseBearer(req);
  if (!t) return null;
  const a = admins.find(x => x.token === t) || null;
  return (a && a.disabled) ? null : a;
}
// 文档资产类型（字符串枚举）→ 内部资产类型（空串表示无效）
function v1AssetFromCode(code) {
  const map = {
    SHOP_BALANCE: ASSET_TYPE.STORE_BALANCE,
    SHOP_TICKET: ASSET_TYPE.STORE_TICKET,
    GLOBAL_WEEK_PASS: ASSET_TYPE.GLOBAL_WEEK_TICKET,
    GLOBAL_MONTH_PASS: ASSET_TYPE.GLOBAL_MONTH_TICKET,
    GLOBAL_INVITE: ASSET_TYPE.GLOBAL_INVITATION,
    GLOBAL_CHAMPION_CARD: ASSET_TYPE.GLOBAL_CHAMPION_CARD,
  };
  return map[String(code == null ? '' : code).trim()] || '';
}
// 内部资产类型 → 文档资产类型字符串（用于响应输出，便于第三方对接）
function v1AssetCode(at) {
  return at === ASSET_TYPE.STORE_BALANCE ? 'SHOP_BALANCE'
    : at === ASSET_TYPE.STORE_TICKET ? 'SHOP_TICKET'
      : at === ASSET_TYPE.GLOBAL_WEEK_TICKET ? 'GLOBAL_WEEK_PASS'
        : at === ASSET_TYPE.GLOBAL_MONTH_TICKET ? 'GLOBAL_MONTH_PASS'
          : at === ASSET_TYPE.GLOBAL_INVITATION ? 'GLOBAL_INVITE'
            : at === ASSET_TYPE.GLOBAL_CHAMPION_CARD ? 'GLOBAL_CHAMPION_CARD' : String(at || '');
}
// 解析门店作用域：店长强制落绑定门店；超管用 X-Shop-Id（缺省回主店）
function v1ResolveShopId(me, req) {
  const headerShop = String(req.headers['x-shop-id'] || req.headers['X-Shop-Id'] || '').trim();
  if (isStoreAdmin(me)) {
    const ids = adminStoreIds(me);
    if (headerShop && ids.indexOf(headerShop) >= 0) return headerShop;
    return ids[0] || MAIN_STORE_ID;
  }
  return headerShop || MAIN_STORE_ID;
}
// 解析门店作用域（带越权拦截）：与遗留 /api/consume/verify、/api/admin/asset/adjust 一致 ——
// 显式传入的门店若不在管理员可管理范围，返回 { error:403 }（而非静默强制落本店），避免误以为在操作别店。
// 未传门店时：店长落本店、超管回主店。返回 { ok:true, storeId } 或 { error, message }。
function v1ScopeShop(me, req, body) {
  const headerShop = String(req.headers['x-shop-id'] || req.headers['X-Shop-Id'] || '').trim();
  const requested = String((body && body.shopId != null ? body.shopId : '') || headerShop || '').trim();
  if (isStoreAdmin(me)) {
    const ids = adminStoreIds(me);
    if (requested) {
      if (ids.indexOf(requested) < 0) return { error: 403, message: '无权操作该门店' };
      return { ok: true, storeId: requested };
    }
    return { ok: true, storeId: ids[0] || MAIN_STORE_ID };
  }
  if (requested) {
    if (!isActiveStore(requested)) return { error: 400, message: '门店不存在或已停用' };
    return { ok: true, storeId: requested };
  }
  return { ok: true, storeId: MAIN_STORE_ID };
}
// 统一成功/错误响应（带 requestId）
function v1Send(res, data, httpStatus) {
  const c = httpStatus || 200;
  return sendJSON(res, c, { code: c, msg: c === 200 ? 'success' : 'error', data: data === undefined ? {} : data, requestId: genId('req') });
}
function v1Err(res, httpStatus, msg) {
  return v1Send(res, { message: msg || 'error' }, httpStatus || 400);
}
// 台账记录 → v1 输出（assetType 用文档字符串枚举）
function v1LedgerOut(r) {
  return {
    recordId: r.id, storeId: r.storeId, storeName: r.storeId ? storeNameById(r.storeId) : '全局',
    viaStoreId: r.viaStoreId || null,
    assetType: v1AssetCode(r.assetType), assetTypeKey: r.assetType, assetTypeLabel: assetTypeLabel(r.assetType),
    changeAmount: r.changeAmount, beforeAmount: r.beforeAmount, afterAmount: r.afterAmount,
    bizType: r.bizType, bizTypeLabel: BIZ_TYPE_LABEL[r.bizType] || r.bizType, bizId: r.bizId,
    remark: r.remark, operator: r.operator, createTime: r.ts,
  };
}
// 读取某用户在指定资产维度的当前快照值（余额为元，票类为张数）
function readAssetValue(u, storeId, assetType) {
  if (assetType === ASSET_TYPE.STORE_BALANCE) return getStoreBalance(u, storeId);
  if (assetType === ASSET_TYPE.STORE_TICKET) return getStoreTicket(u, storeId);
  if (assetType === ASSET_TYPE.GLOBAL_WEEK_TICKET) return Number(u.weekTicket) || 0;
  if (assetType === ASSET_TYPE.GLOBAL_MONTH_TICKET) return Number(u.monthlyTickets) || 0;
  if (assetType === ASSET_TYPE.GLOBAL_CHAMPION_CARD) return Number(u.championCards) || 0;
  if (assetType === ASSET_TYPE.GLOBAL_INVITATION) return countUnusedInvitations(u);
  return 0;
}
// 应用一次增量（邀请函为数组，不走此路径）
function applyAssetDelta(u, storeId, assetType, delta) {
  if (assetType === ASSET_TYPE.STORE_BALANCE) return addStoreBalance(u, storeId, delta);
  if (assetType === ASSET_TYPE.STORE_TICKET) return addStoreTicket(u, storeId, delta);
  if (assetType === ASSET_TYPE.GLOBAL_WEEK_TICKET) { u.weekTicket = Math.max(0, Math.round(((Number(u.weekTicket) || 0) + delta) * 100) / 100); return; }
  if (assetType === ASSET_TYPE.GLOBAL_MONTH_TICKET) { u.monthlyTickets = Math.max(0, Math.round(((Number(u.monthlyTickets) || 0) + delta) * 100) / 100); return; }
  if (assetType === ASSET_TYPE.GLOBAL_CHAMPION_CARD) { u.championCards = Math.max(0, Math.round(((Number(u.championCards) || 0) + delta) * 100) / 100); return; }
}
// 台账幂等判定：同一业务单据的同一资产维度不得重复入账。
// 按「用户」维度隔离——一个业务单号可能要发给多个用户（如赛事奖励一批获奖者），不能因第一名用户已入账就拦掉其余用户。
function ledgerHas(bizType, bizId, assetType, storeId, userId) {
  if (!bizType || !bizId) return false;
  const bid = String(bizId);
  return assetRecords.some(r => r.bizType === bizType && r.bizId === bid
    && r.assetType === assetType && String(r.storeId || '') === String(storeId || '')
    && (!userId || r.userId === userId));
}
// 追加一条台账记录（只增）
function appendAssetRecord(rec) {
  const delta = Math.round((Number(rec.changeAmount) || 0) * 100) / 100;
  const _storeAsset = isStoreAssetType(rec.assetType);
  const row = {
    id: genId('ar'),
    ts: new Date().toISOString(),
    userId: rec.userId || null,
    userNickname: rec.userNickname || '',
    // 门店资产填门店 ID；全局资产恒为 null（需求硬约束）
    storeId: _storeAsset ? (rec.storeId || null) : null,
    // 消费发生门店：全局资产流水 storeId 恒为 null，本字段用于「本店核销了多少通用票」的统计
    viaStoreId: rec.viaStoreId || (_storeAsset ? (rec.storeId || null) : null),
    assetType: rec.assetType || null,
    assetTypeCode: assetTypeCode(rec.assetType),
    changeAmount: delta,
    beforeAmount: Math.round((Number(rec.beforeAmount) || 0) * 100) / 100,
    afterAmount: Math.round((Number(rec.afterAmount) || (Number(rec.beforeAmount) || 0) + delta) * 100) / 100,
    bizType: rec.bizType || BIZ_TYPE.SYSTEM,
    bizId: rec.bizId ? String(rec.bizId) : null,
    remark: rec.remark || '',
    operator: rec.operator || flowOperator,
    operatorType: rec.operatorType || 'system',
    ip: rec.ip || '',
  };
  assetRecords.unshift(row);
  saveAssetRecords();
  return row;
}
function saveAssetRecords() { try { saveJSON(ASSET_RECORD_FILE, assetRecords); } catch (e) {} }

// 统一资产变更入口（新接口专用）：幂等校验 → 校验不为负 → 变更快照 → 落台账
// 返回值：{ ok, before, after } / { duplicate:true } / { error }
function applyAssetChange(u, opts) {
  const o = opts || {};
  const assetType = assetTypeFromInput(o.assetType);
  if (!assetType) return { error: '资产类型无效' };
  if (assetType === ASSET_TYPE.GLOBAL_INVITATION) return { error: '邀请函请使用专用发放 / 撤回接口' };
  const storeId = isStoreAssetType(assetType) ? (o.storeId || MAIN_STORE_ID) : null;
  const delta = Math.round((Number(o.delta) || 0) * 100) / 100;
  if (!delta) return { error: '变动数值不能为 0' };
  if (ledgerHas(o.bizType, o.bizId, assetType, storeId, u.id)) return { duplicate: true };
  const before = readAssetValue(u, storeId, assetType);
  const after = Math.round((before + delta) * 100) / 100;
  if (after < 0) {
    return { error: `${assetTypeLabel(assetType)}不足：当前 ${before}，需扣减 ${Math.abs(delta)}` };
  }
  applyAssetDelta(u, storeId, assetType, delta);
  const now = readAssetValue(u, storeId, assetType);
  const row = appendAssetRecord({
    userId: u.id, userNickname: u.nickname, storeId, assetType,
    viaStoreId: o.viaStoreId || null,
    changeAmount: delta, beforeAmount: before, afterAmount: now,
    bizType: o.bizType, bizId: o.bizId, remark: o.remark || '',
    operator: o.operator, operatorType: o.operatorType,
  });
  return { ok: true, before, after: now, recordId: row && row.id };
}

// 用户流水类型 → 业务场景（bizType）：存量写路径无需逐个改造即可被台账正确归类
const TX_TYPE_BIZ = {
  recharge: BIZ_TYPE.RECHARGE,
  ticket_exchange: BIZ_TYPE.PURCHASE,
  ticket_use: BIZ_TYPE.CONSUME, consume: BIZ_TYPE.CONSUME, rebuy: BIZ_TYPE.CONSUME, addon: BIZ_TYPE.CONSUME,
  invitation_use: BIZ_TYPE.CONSUME, champion_card_use: BIZ_TYPE.CONSUME,
  ticket_award: BIZ_TYPE.EVENT_REWARD, monthly_ticket_award: BIZ_TYPE.EVENT_REWARD, champion_card_award: BIZ_TYPE.EVENT_REWARD, points_award: BIZ_TYPE.EVENT_REWARD,
  ticket_refund: BIZ_TYPE.REFUND, invitation_refund: BIZ_TYPE.REFUND, refund: BIZ_TYPE.REFUND,
  ticket_issue: BIZ_TYPE.MANUAL, monthly_ticket_issue: BIZ_TYPE.MANUAL, week_ticket_issue: BIZ_TYPE.MANUAL,
  ticket_deduct: BIZ_TYPE.MANUAL, monthly_ticket_deduct: BIZ_TYPE.MANUAL, week_ticket_deduct: BIZ_TYPE.MANUAL, champion_card_deduct: BIZ_TYPE.MANUAL,
  manual_adjust: BIZ_TYPE.MANUAL,
};
// 由「用户流水」推导资产台账记录：存量写路径（未显式调用 applyAssetChange）统一走这里，
// 保证任何一次资产变更都有台账，无需逐个改造调用点。
// 推导依据：tx.assetType（资产维度）+ amount（金额）/ ticketCount（张数）；after 取变更后的快照。
function deriveLedgerFromTx(user, tx, sid, after) {
  const rows = []; // [assetType, delta, beforeAmount]
  const at = tx.assetType;
  // 显式行优先（复杂业务如「冠军卡返还 1 张」而 ticketCount 仅用于展示时）
  if (Array.isArray(tx.ledgerRows)) {
    tx.ledgerRows.forEach(r => {
      const t2 = assetTypeFromInput(r.assetType);
      const d = Math.round((Number(r.delta) || 0) * 100) / 100;
      if (!t2 || !d) return;
      rows.push([t2, d, readAssetValue(user, t2 === ASSET_TYPE.STORE_BALANCE || t2 === ASSET_TYPE.STORE_TICKET ? sid : null, t2) - d]);
    });
  } else if (tx.type === 'ticket_exchange') {
    // 兑换：扣门店余额 + 得门店门票（一进一出，两条台账）
    if (tx.amount) rows.push([ASSET_TYPE.STORE_BALANCE, tx.amount, after.balance - tx.amount]);
    if (tx.ticketCount) rows.push([ASSET_TYPE.STORE_TICKET, tx.ticketCount, after.tickets - tx.ticketCount]);
  } else if (at === ASSET_TYPE.STORE_BALANCE) {
    if (tx.amount) rows.push([at, tx.amount, after.balance - tx.amount]);
  } else if (at === ASSET_TYPE.STORE_TICKET) {
    const d = tx.ticketCount || tx.amount;
    if (d) rows.push([at, d, after.tickets - d]);
  } else if (at === ASSET_TYPE.GLOBAL_WEEK_TICKET) {
    const d = tx.ticketCount || tx.amount;
    if (d) rows.push([at, d, (after.weekTicket || 0) - d]);
  } else if (at === ASSET_TYPE.GLOBAL_MONTH_TICKET) {
    const d = tx.ticketCount || tx.amount;
    if (d) rows.push([at, d, (after.monthlyTickets || 0) - d]);
  } else if (at === ASSET_TYPE.GLOBAL_CHAMPION_CARD) {
    const d = tx.ticketCount || tx.amount;
    if (d) rows.push([at, d, (after.championCards || 0) - d]);
  } else if (at === ASSET_TYPE.GLOBAL_INVITATION) {
    const d = tx.ticketCount || (tx.type === 'invitation_refund' ? 1 : -1);
    rows.push([at, d, (after.invitationUnused || 0) - d]);
  }
  rows.forEach(([assetType, delta, before]) => {
    appendAssetRecord({
      userId: user.id, userNickname: user.nickname,
      storeId: isStoreAssetType(assetType) ? sid : null, assetType,
      viaStoreId: tx.viaStoreId || null,
      changeAmount: delta, beforeAmount: before, afterAmount: before + delta,
      bizType: tx.bizType || TX_TYPE_BIZ[tx.type] || BIZ_TYPE.SYSTEM,
      bizId: tx.bizId || tx.orderId || tx.tournamentId || null,
      remark: tx.desc || '', operator: tx.operator || flowOperator,
      operatorType: tx.operatorType || (tx.operator ? 'admin' : 'system'),
      ip: tx.ip || '',
    });
  });
}

// ── 消费核销（统一实现，被 /api/consume/verify 与 /api/user/consume/verify 复用）──
// 固定优先级：邀请函 → 周票 → 月票 → 门店门票 → 门店余额（全局通用票优先、门店资产兜底；前端不可改序）
// 只扣「发生消费门店」的隔离资产；全局资产 storeId 恒为 null（本字段 viaStoreId 记消费门店，供报表统计）
// 充足性预校验保证「不扣一半」；bizNo 幂等（按用户维度）防重复核销。
function performConsume(user, opts) {
  const o = opts || {};
  const storeId = String(o.storeId || MAIN_STORE_ID);
  const needTotal = Math.round((Number(o.consumeCount) || 0) * 100) / 100;
  if (!(needTotal > 0)) return { status: 400, error: '请输入有效的核销数量' };
  const bizNo = String(o.bizNo || '').trim().slice(0, 64);
  if (!bizNo) return { status: 400, error: '缺少业务单号 bizNo，无法保证幂等' };
  if (assetRecords.some(r => r.bizType === BIZ_TYPE.CONSUME && r.bizId === bizNo && r.userId === user.id)) {
    return { status: 409, duplicate: true, error: '该业务单号已核销，请勿重复提交' };
  }
  const remark = String(o.remark || '').trim().slice(0, 200) || '消费核销';
  const actor = o.actor || '系统';
  const opType = o.operatorType || 'system';
  // 核销优先级（设计文档 §核销优先级：全局通用票优先，门店资产兜底）
  // 邀请函 > 周票 > 月票 > 门店门票 > 门店余额
  const plan = [
    [ASSET_TYPE.GLOBAL_INVITATION, null],
    [ASSET_TYPE.GLOBAL_WEEK_TICKET, null],
    [ASSET_TYPE.GLOBAL_MONTH_TICKET, null],
    [ASSET_TYPE.STORE_TICKET, storeId],
    [ASSET_TYPE.STORE_BALANCE, storeId],
  ];
  // 充足性预校验：不足则整体不落账（等价于事务回滚，保证不会「扣一半」）
  const totalAvail = plan.reduce((a, [at, sid]) => a + readAssetValue(user, sid, at), 0);
  if (totalAvail < needTotal) {
    return { status: 400, error: `资产不足：本次需核销 ${needTotal}，当前可用合计 ${Math.round(totalAvail * 100) / 100}（邀请函 / 周票 / 月票 / 门店门票 / 门店余额）` };
  }
  let remain = needTotal;
  const detail = [];
  for (const [assetType, sid] of plan) {
    if (remain <= 0) break;
    const avail = readAssetValue(user, sid, assetType);
    if (avail <= 0) continue;
    const use = Math.min(remain, avail);
    if (assetType === ASSET_TYPE.GLOBAL_INVITATION) {
      // 邀请函为数组：逐个作废（保持「未使用邀请函 = 资产口径」）
      let n = use, used = 0;
      user.invitations = (Array.isArray(user.invitations) ? user.invitations : []).map(inv => {
        if (n > 0 && inv && !inv.used) { n--; used++; return Object.assign({}, inv, { used: true, usedAt: new Date().toISOString(), usedTid: String(bizNo) }); }
        return inv;
      });
      addUserTransaction(user, {
        type: 'consume', amount: 0, ticketCount: 0, storeId, viaStoreId: storeId,
        assetType: ASSET_TYPE.GLOBAL_INVITATION, bizType: BIZ_TYPE.CONSUME, bizId: bizNo,
        ledgerRows: [{ assetType: ASSET_TYPE.GLOBAL_INVITATION, delta: -used, viaStoreId: storeId }],
        desc: `消费核销 ${used} 张邀请函（${storeNameById(storeId)} · 单号 ${bizNo}）`, operator: actor,
      });
      detail.push({ assetTypeCode: assetTypeCode(assetType), assetTypeKey: assetType, usedNum: used });
      remain = Math.round((remain - used) * 100) / 100;
      continue;
    }
    const rr = applyAssetChange(user, {
      storeId: sid, assetType, delta: -use,
      bizType: BIZ_TYPE.CONSUME, bizId: bizNo, remark,
      viaStoreId: storeId, operator: actor, operatorType: opType,
    });
    if (rr.error) return { status: 400, error: rr.error };
    const isBalance = assetType === ASSET_TYPE.STORE_BALANCE;
    addUserTransaction(user, {
      type: 'consume',
      amount: isBalance ? -use : 0,
      ticketCount: isBalance ? 0 : -use,
      storeId, viaStoreId: storeId, assetType, ledgerDone: true,
      desc: `消费核销 ${use}${isBalance ? ' 元' : ' 张'}${assetTypeLabel(assetType)}（${storeNameById(storeId)} · 单号 ${bizNo}）`,
      operator: actor,
    });
    detail.push({ assetTypeCode: assetTypeCode(assetType), assetTypeKey: assetType, usedNum: use });
    remain = Math.round((remain - use) * 100) / 100;
  }
  saveUsers(); saveAssetRecords(); broadcastAccountUpdated();
  return {
    ok: true, bizNo, storeId, consumeDetail: detail, consumeCount: needTotal,
    remainStoreBalance: getStoreBalance(user, storeId), remainStoreTicket: getStoreTicket(user, storeId),
    remainWeekTicket: Number(user.weekTicket) || 0, remainMonthTicket: Number(user.monthlyTickets) || 0,
    remainInvitation: countUnusedInvitations(user), user: adminScopedUser(o.admin, user),
  };
}

// ── 分店财务报表（以资产台账为准；口径见产品文档 §12.11）──
// 门店资产按 storeId 归集；全局资产（周票/月票/邀请函）流水 storeId 恒为 null，
// 按「消费发生门店 viaStoreId」归集本店核销数。实时计算、不缓存（快照仅用于页面展示）。
function buildStoreFinanceReport(storeId, fromTs, toTs) {
  const inRange = r => (isNaN(fromTs) || Date.parse(r.ts) >= fromTs) && (isNaN(toTs) || Date.parse(r.ts) <= toTs);
  const pick = (at, storeMatch, bizSet, sign) => assetRecords.filter(r =>
    r.assetType === at && storeMatch(r) && inRange(r)
    && (!bizSet || bizSet.indexOf(r.bizType) >= 0)
    && (sign > 0 ? r.changeAmount > 0 : r.changeAmount < 0)
  ).reduce((a, r) => a + Math.abs(r.changeAmount), 0);
  const storeIdOf = sid => (r => r.storeId === sid);
  const viaStore = sid => (r => r.viaStoreId === sid);
  const round2 = v => Math.round(v * 100) / 100;
  const scopeStores = storeId ? stores.filter(s => s.id === storeId) : stores;
  return scopeStores.map(s => {
    const sid = s.id;
    return {
      storeId: sid, storeName: s.name,
      rechargeTotal: round2(pick(ASSET_TYPE.STORE_BALANCE, storeIdOf(sid), [BIZ_TYPE.RECHARGE], 1)),
      // 「售卖」严格只算购买门票；后台手动赠送 / 活动发放另列，避免把赠送混进营收口径
      sellStoreTicketTotal: pick(ASSET_TYPE.STORE_TICKET, storeIdOf(sid), [BIZ_TYPE.PURCHASE], 1),
      grantStoreTicketTotal: pick(ASSET_TYPE.STORE_TICKET, storeIdOf(sid), [BIZ_TYPE.MANUAL, BIZ_TYPE.ACTIVITY], 1),
      eventRewardTicketTotal: pick(ASSET_TYPE.STORE_TICKET, storeIdOf(sid), [BIZ_TYPE.EVENT_REWARD], 1),
      consumeStoreBalanceTotal: round2(pick(ASSET_TYPE.STORE_BALANCE, storeIdOf(sid), [BIZ_TYPE.CONSUME], -1)),
      consumeStoreTicketTotal: pick(ASSET_TYPE.STORE_TICKET, storeIdOf(sid), [BIZ_TYPE.CONSUME], -1),
      consumeWeekTicketTotal: pick(ASSET_TYPE.GLOBAL_WEEK_TICKET, viaStore(sid), [BIZ_TYPE.CONSUME], -1),
      consumeMonthTicketTotal: pick(ASSET_TYPE.GLOBAL_MONTH_TICKET, viaStore(sid), [BIZ_TYPE.CONSUME], -1),
      consumeInvitationTotal: pick(ASSET_TYPE.GLOBAL_INVITATION, viaStore(sid), [BIZ_TYPE.CONSUME], -1),
      refundAmount: round2(pick(ASSET_TYPE.STORE_BALANCE, storeIdOf(sid), [BIZ_TYPE.REFUND], 1)),
      refundTicket: pick(ASSET_TYPE.STORE_TICKET, storeIdOf(sid), [BIZ_TYPE.REFUND], 1),
    };
  });
}
// 分店财务报表 → CSV（接口导出与定时邮件共用同一份实现，保证「看到的」与「收到的」完全一致）
const STORE_FINANCE_COLS = ['门店ID', '门店名称', '门店余额充值', '门店门票售卖', '后台/活动发放门票', '赛事奖励门票',
  '门店余额核销', '门店门票核销', '周票核销', '月票核销', '邀请函核销', '退款金额', '退款门票'];
function buildStoreFinanceCsv(reports) {
  const esc = c => {
    const s = String(c === undefined || c === null ? '' : c);
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const rows = (reports || []).map(r => [r.storeId, r.storeName, r.rechargeTotal, r.sellStoreTicketTotal, r.grantStoreTicketTotal,
    r.eventRewardTicketTotal, r.consumeStoreBalanceTotal, r.consumeStoreTicketTotal, r.consumeWeekTicketTotal,
    r.consumeMonthTicketTotal, r.consumeInvitationTotal, r.refundAmount, r.refundTicket]);
  return '\ufeff' + [STORE_FINANCE_COLS].concat(rows).map(r => r.map(esc).join(',')).join('\r\n');
}
// 门店财务报表邮件配置：店长可自行设置本店（超管可设任一店），默认关闭、每日 09:00
function storeReportMailOf(s) {
  const m = (s && s.reportMail) || {};
  return {
    enabled: !!m.enabled,
    emailTo: typeof m.emailTo === 'string' ? m.emailTo : '',
    freq: (m.freq === 'weekly' || m.freq === 'monthly') ? m.freq : 'daily',
    hour: Number.isFinite(Number(m.hour)) ? Math.min(23, Math.max(0, parseInt(m.hour, 10))) : 9,
    minute: Number.isFinite(Number(m.minute)) ? Math.min(59, Math.max(0, parseInt(m.minute, 10))) : 0,
    weekDay: Number.isFinite(Number(m.weekDay)) ? Math.min(7, Math.max(1, parseInt(m.weekDay, 10))) : 1,
    monthDay: Number.isFinite(Number(m.monthDay)) ? Math.min(31, Math.max(1, parseInt(m.monthDay, 10))) : 1,
    lastRunAt: m.lastRunAt || null,
  };
}

// 发送某门店的财务报表邮件（定时任务与「立即发送」共用同一实现 → 收到的一定是当前口径）
async function sendStoreFinanceMail(store, opts) {
  const o = opts || {};
  const mail = storeReportMailOf(store);
  const tos = parseEmailList(mail.emailTo);
  if (!tos.length) return { ok: false, error: '未配置有效收件邮箱' };
  const fromTs = Number.isFinite(o.fromTs) ? o.fromTs : NaN;
  const toTs = Number.isFinite(o.toTs) ? o.toTs : NaN;
  const reports = buildStoreFinanceReport(store.id, fromTs, toTs);
  const csv = buildStoreFinanceCsv(reports);
  const dir = path.join(DATA_DIR, 'reports');
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (e) { /* 目录已存在 */ }
  const stamp = new Date().toISOString().slice(0, 10);
  const fileName = `分店财务报表_${store.id}_${stamp}.csv`;
  const full = path.join(dir, fileName);
  try { fs.writeFileSync(full, csv, 'utf8'); } catch (e) { return { ok: false, error: '报表文件写入失败：' + e.message }; }
  const clubName = serverConfig.clubName || '智竞俱乐部';
  const rep = reports[0] || {};
  const cell = (k, v, money) => `<tr><th style="text-align:left;padding:6px 10px;background:#f6f7f9;">${escapeHtml(k)}</th><td style="padding:6px 10px;">${money ? '¥' : ''}${escapeHtml(String(v))}</td></tr>`;
  const html = `<div style="font-family:sans-serif;padding:20px;color:#222;">
    <h2 style="margin:0 0 6px;">${escapeHtml(clubName)} · ${escapeHtml(store.name)} 财务报表</h2>
    <p style="color:#666;font-size:13px;margin:0 0 12px;">统计区间：${escapeHtml(o.rangeLabel || '全部时间')}（数据源＝资产变动台账，实时口径；本邮件仅含本门店数据）</p>
    <table cellspacing="0" cellpadding="0" style="border-collapse:collapse;font-size:13px;border:1px solid #e5e7eb;">
      ${cell('门店余额充值', rep.rechargeTotal, true)}
      ${cell('门店门票售卖', rep.sellStoreTicketTotal)}
      ${cell('后台/活动发放门票', rep.grantStoreTicketTotal)}
      ${cell('赛事奖励门票', rep.eventRewardTicketTotal)}
      ${cell('门店余额核销', rep.consumeStoreBalanceTotal, true)}
      ${cell('门店门票核销', rep.consumeStoreTicketTotal)}
      ${cell('本店核销周票', rep.consumeWeekTicketTotal)}
      ${cell('本店核销月票', rep.consumeMonthTicketTotal)}
      ${cell('本店核销邀请函', rep.consumeInvitationTotal)}
      ${cell('退款金额', rep.refundAmount, true)}
      ${cell('退款门票', rep.refundTicket)}
    </table>
    <p style="color:#888;font-size:12px;margin-top:10px;">周票 / 月票 / 邀请函核销仅统计、不计入本店营收。附件为完整 CSV。</p>
  </div>`;
  const r = await sendEmail({
    to: tos,
    subject: `【${clubName}】${store.name} 财务报表 ${stamp}`,
    text: `${store.name} 财务报表（${o.rangeLabel || '全部时间'}），详见附件 CSV。`,
    html,
    attachments: [{ filename: fileName, path: full }],
  });
  return { ok: !!r.ok, error: r.error, tos, fileName, reports };
}

// 去除敏感字段的管理员信息
function publicAdmin(a) {
  const { passwordHash, token, ...pub } = a;
  pub.disabled = !!a.disabled;
  if (!pub.phone) pub.phone = '';
  if (!pub.email) pub.email = '';
  pub.emailVerified = !!a.emailVerified;
  return pub;
}

// —— 管理员手机号绑定（用户名 / 手机号均可登录） ——
// 归一化比对用：统一 trim + 小写（手机号本身无大小写，用户名大小写不敏感登录沿用旧规则）
function normAccText(s) {
  return String(s == null ? '' : s).trim().toLowerCase();
}
function normalizeAdminPhone(p) {
  return String(p == null ? '' : p).trim();
}
// 查找登录账号：支持用户名 / 绑定手机号 / 已验证邮箱
// 用户名区分大小写；手机号/邮箱按规范不区分大小写（手机号本身无大小写，邮箱 RFC 转小写比对）。
function findAdminByAccount(acc) {
  const key = String(acc || '').trim();
  if (!key) return null;
  const lowerKey = key.toLowerCase();
  return admins.find(x => String(x.username || '').trim() === key)
    || admins.find(x => x.phone && normAccText(x.phone) === lowerKey)
    || admins.find(x => x.email && x.emailVerified && normAccText(x.email) === lowerKey)
    || null;
}
// 按「已绑定手机号 / 已绑定邮箱」定位管理员（验证码登录 / 发码用）。
// 与密码登录不同：能收到验证码即已证明持有该手机号 / 邮箱，故邮箱不强制 emailVerified。
function findAdminByPhone(phone) {
  const key = normAccText(phone);
  if (!key) return null;
  return admins.find(x => x.phone && normAccText(x.phone) === key) || null;
}
function findAdminByEmail(email) {
  const key = normAccText(email);
  if (!key) return null;
  return admins.find(x => x.email && normAccText(x.email) === key) || null;
}
// 手机号格式校验（空字符串 = 解绑，合法）
function adminPhoneErr(phone) {
  const s = normalizeAdminPhone(phone);
  if (!s) return null;
  return /^\d{11}$/.test(s) ? null : '手机号需为 11 位数字';
}
// 手机号冲突校验：不能与其他管理员的手机号重复，也不能与任一管理员的用户名重复（避免登录二义）
function adminPhoneConflict(phone, ignoreId) {
  const s = normalizeAdminPhone(phone);
  if (!s) return null;
  const same = admins.find(a => a.id !== ignoreId && a.phone && normAccText(a.phone) === s);
  if (same) return `该手机号已被管理员「${same.username}」绑定`;
  const un = admins.find(a => a.id !== ignoreId && normAccText(a.username) === s);
  if (un) return `该手机号与管理员「${un.username}」的用户名重复，无法绑定`;
  return null;
}

// 流水操作人：由调用方在执行用户资产操作前设置；默认「系统」
let flowOperator = '系统';
function addUserTransaction(user, tx) {
  if (!user.transactions) user.transactions = [];
  // 各调用点均为「先变更资产、再记账」，故此处的账户资产即该笔流水发生后的余额快照，
  // 供流水明细展示「变动后余额」与后续回溯核对（balanceAfter / assetsAfter）。
  // 多门店：按 tx.storeId 计算门店隔离资产的变动后快照（主店即用户顶层 balance/tickets）
  const _sid = tx.storeId || MAIN_STORE_ID;
  const assetsAfter = {
    storeId: _sid,
    balance: getStoreBalance(user, _sid),
    tickets: getStoreTicket(user, _sid),
    monthlyTickets: Number(user.monthlyTickets) || 0,
    championCards: Number(user.championCards) || 0,
    weekTicket: Number(user.weekTicket) || 0,
    invitationUnused: countUnusedInvitations(user),
  };
  user.transactions.unshift({
    id: genId('tx'),
    type: tx.type,
    amount: tx.amount || 0,
    ticketCount: tx.ticketCount || 0,
    points: tx.points || 0, // 积分奖励数值（供财务报表汇总「奖励积分」）
    desc: tx.desc || '',
    tournamentId: tx.tournamentId || null,
    operator: tx.operator || flowOperator,
    orderId: tx.orderId || null,   // 关联单据号（如充值订单 ro_xxx），供流水 ↔ 订单 ↔ 操作日志互查
    channel: tx.channel || null,   // 收付渠道（wechat / alipay 等，充值类流水使用）
    storeId: _sid,                 // 来源门店（分店财务独立关键字段）
    assetType: tx.assetType || null, // 资产类型（门店余额/门店门票/通用票…）
    createdAt: new Date().toISOString(),
    balanceAfter: assetsAfter.balance,
    assetsAfter,
  });
  // 统一台账：把本次流水映射为「资产变动流水」（存量写路径全覆盖；显式走 applyAssetChange 的路径传 ledgerDone 跳过）
  if (!tx.ledgerDone) {
    try { deriveLedgerFromTx(user, tx, _sid, assetsAfter); } catch (e) { /* 台账异常不影响资产操作 */ }
  }
  // 流水不做任何条数截断：全部保留，供全局流水 / 报表 / 回溯查询使用
  try {
    if (Number(tx.amount) < 0 && user.emailVerified && user.email && user.emailNotify && user.emailNotify.balanceConsume) {
      notifyBalanceConsume(user, tx);
    }
  } catch (e) { /* 通知异常不影响资产操作 */ }
}

// 
// 

// 注册/找回密码 验证码：内存存储（重启清空）；10 分钟过期、60 秒重发限频
const emailCodes = new Map(); // email(小写) -> { code, expires, lastSent, purpose }
const emailOutbox = [];       // 测试模式(jsonTransport)下最近发出的邮件（排查模板口径 / 回归核对）
const EMAIL_CODE_TTL = 10 * 60 * 1000;     // 验证码有效期 10 分钟
const EMAIL_CODE_RESEND = 60 * 1000;       // 重发间隔 60 秒
const EMAIL_CODE_LEN = 6;

function isValidEmail(s) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(s || '').trim());
}

// 解析「多个收件人」输入：支持 逗号 / 分号（半角·全角）/ 空白 分隔，自动去重并剔除非法地址。
// 统一由本函数处理，避免「保存时按分号拆、发送时只按逗号拆」这类前后不一致。
function parseEmailList(v) {
  const seen = new Set();
  return String(v == null ? '' : v)
    .split(/[,;，；\s]+/)
    .map(s => s.trim())
    .filter(s => isValidEmail(s))
    .filter(s => { const k = s.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
}

function escapeHtml(s) {
  return String(s === undefined || s === null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function genEmailCode() {
  let s = '';
  for (let i = 0; i < EMAIL_CODE_LEN; i++) s += Math.floor(Math.random() * 10);
  return s;
}

// 懒创建并复用 transporter；SMTP 配置变更时调用 resetEmailTransporter() 重建
function emailTransporter() {
  if (!nodemailer) return null;
  const e = serverConfig.email;
  if (!e || !e.enabled) return null;
  if (!emailTransporter._t) {
    if (e.jsonTransport) {
      // 测试/开发模式：仅构建邮件不真实发送（nodemailer jsonTransport）
      emailTransporter._t = nodemailer.createTransport({ jsonTransport: true });
    } else {
      if (!e.host || !e.user || !e.pass) return null;
      emailTransporter._t = nodemailer.createTransport({
        host: e.host,
        port: parseInt(e.port, 10) || 465,
        secure: !!e.secure,
        auth: { user: e.user, pass: e.pass },
        connectionTimeout: 15000,
        greetingTimeout: 15000,
      });
    }
  }
  return emailTransporter._t;
}
function resetEmailTransporter() { emailTransporter._t = null; }

function sendEmail(opts) {
  return new Promise((resolve) => {
    const tr = emailTransporter();
    // 这里给出可直接照做的排查指引，而不是一句含糊的「发送失败」。
    if (!tr) return resolve({ ok: false, error: '邮件服务未配置或未启用：请管理员在「系统设置 → 邮件服务(SMTP)」中填写发件邮箱与授权码并启用后重试' });
    const e = serverConfig.email;
    const from = e.from || e.user;
    tr.sendMail({
      from: from,
      to: Array.isArray(opts.to) ? opts.to.join(',') : opts.to,
      subject: opts.subject || '',
      text: opts.text || '',
      html: opts.html || '',
      attachments: opts.attachments || [],
    }, (err, info) => {
      if (err) { console.error('[!] 邮件发送失败:', err.message); resolve({ ok: false, error: String(err.message || err) }); }
      else {
        // 测试模式（jsonTransport）不真实投递 → 记入「模拟发件箱」，供人工排查与自动化回归核对
        // 主题 / 正文是否与该用途匹配（历史上出现过身份验证邮件写成「注册验证码」的问题）。
        if (serverConfig.email && serverConfig.email.jsonTransport) {
          emailOutbox.unshift({
            to: Array.isArray(opts.to) ? opts.to.join(',') : String(opts.to || ''),
            subject: String(opts.subject || ''),
            text: String(opts.text || '').slice(0, 4000),
            html: String(opts.html || '').slice(0, 16000),
            at: new Date().toISOString(),
          });
          if (emailOutbox.length > 50) emailOutbox.length = 50;
        }
        resolve({ ok: true, info });
      }
    });
  });
}

// 验证码用途的中文文案（标题 / 邮件正文动作描述）。
// ⚠️ 本表同时充当「允许的用途」白名单（send-code 由本表派生校验）——新增用途只改这里一处，
//    避免出现「用途没登记 → 落到兜底文案 → 邮件标题张冠李戴（例如身份验证发成注册验证码）」。
const EMAIL_CODE_PURPOSE = {
  register: { title: '注册验证码', action: '完成注册' },
  reset: { title: '找回密码验证码', action: '找回密码' },
  login: { title: '邮箱登录验证码', action: '邮箱验证码登录' },
  bind: { title: '绑定邮箱验证码', action: '绑定邮箱' },
  unbind: { title: '解绑邮箱验证码', action: '解绑邮箱' },
  'bind-old': { title: '更换邮箱身份验证码', action: '验证当前邮箱身份以更换邮箱' },
  // 互补：用「已绑定邮箱」验证身份来更换手机号（选手端 / 管理端各一）
  'verify-for-phone': { title: '身份验证码', action: '验证邮箱身份以更换手机号' },
  'admin-verify-for-phone': { title: '身份验证码', action: '验证邮箱身份以更换管理员手机号' },
  'admin-bind': { title: '管理员绑定邮箱验证码', action: '绑定管理员邮箱' },
  'admin-unbind': { title: '管理员解绑邮箱验证码', action: '解绑管理员邮箱' },
  'admin-bind-old': { title: '更换管理员邮箱身份验证码', action: '验证当前邮箱身份以更换管理员邮箱' },
  // 管理员「验证码登录」后台（免密码）
  'admin-login': { title: '管理员登录验证码', action: '验证码登录管理后台' },
  // 敏感操作（清空数据 / 查看或轮换 API 密钥 / 新增管理员 / 功能开关变更 等）的超管二次身份验证
  'super-privilege': { title: '超管身份验证码', action: '验证超级管理员身份以执行敏感操作' },
};
// 未登记用途的兜底文案：保持中性，绝不落到「注册」——否则邮件内容会与实际动作不符
const EMAIL_CODE_FALLBACK = { title: '邮箱验证码', action: '完成身份验证' };
function emailCodeMeta(purpose) {
  const m = EMAIL_CODE_PURPOSE[purpose];
  if (m) return m;
  console.warn('[!] 未登记的邮箱验证码用途：' + purpose + '（请在 EMAIL_CODE_PURPOSE 中补充文案，勿依赖兜底）');
  return EMAIL_CODE_FALLBACK;
}
// 验证码正文文案：与「实际发送」共用同一函数，保证自查接口预览到的就是真实发出的内容
function emailCodeText(meta, code) {
  return `您的${meta.title}为：${code}（${Math.round(EMAIL_CODE_TTL / 60000)} 分钟内有效）。如非本人操作，请忽略本邮件。`;
}
function smsCodeText(meta, code, ttlSec) {
  const clubName = serverConfig.clubName || '智竞俱乐部';
  return `【${clubName}】您的${meta.title}为 ${code}，${Math.round((ttlSec || 600) / 60)} 分钟内有效。如非本人操作请忽略。`;
}
// 发送验证码邮件。返回 Promise<{ ok, error }>
async function issueEmailCode(email, purpose) {
  email = String(email || '').trim().toLowerCase();
  if (!isValidEmail(email)) return { ok: false, error: '邮箱格式不正确' };
  const now = Date.now();
  const rec = emailCodes.get(email);
  if (rec && rec.lastSent && (now - rec.lastSent) < EMAIL_CODE_RESEND) {
    const wait = Math.ceil((EMAIL_CODE_RESEND - (now - rec.lastSent)) / 1000);
    return { ok: false, error: `请 ${wait} 秒后再发送验证码` };
  }
  const meta = emailCodeMeta(purpose);
  const code = genEmailCode();
  emailCodes.set(email, { code, expires: now + EMAIL_CODE_TTL, lastSent: now, purpose });
  const clubName = serverConfig.clubName || '智竞俱乐部';
  const subject = `【${clubName}】${meta.title}`;
  const text = emailCodeText(meta, code);
  const html = buildEmailCodeHtml(code, purpose);
  const r = await sendEmail({ to: email, subject, text, html });
  if (!r.ok) return { ok: false, error: '验证码邮件发送失败：' + (r.error || '请检查 SMTP 配置') };
  return { ok: true };
}

// 邮件服务是否就绪（已启用 SMTP 或处于 jsonTransport 测试模式）
// 注册流程据此决定是否强制邮箱验证码：邮件不可用时放宽，避免无 SMTP 部署下注册被彻底封死。
function isEmailReady() {
  const e = serverConfig && serverConfig.email;
  return !!(e && e.enabled && (e.jsonTransport || (e.host && e.user && e.pass)));
}

function verifyEmailCode(email, code, purpose) {
  email = String(email || '').trim().toLowerCase();
  const rec = emailCodes.get(email);
  if (!rec) return { ok: false, error: '请先获取验证码' };
  if (rec.expires < Date.now()) { emailCodes.delete(email); return { ok: false, error: '验证码已过期，请重新获取' }; }
  if (purpose && rec.purpose && rec.purpose !== purpose) return { ok: false, error: '验证码用途不匹配，请重新获取' };
  if (rec.code !== String(code || '').trim()) return { ok: false, error: '验证码错误' };
  return { ok: true };
}

function consumeEmailCode(email) {
  emailCodes.delete(String(email || '').trim().toLowerCase());
}


// ===========================================================================
// 短信验证码服务（服务商模板化）
// ---------------------------------------------------------------------------
// 配置按「服务商模板」组织，接码平台可随时切换；未接入的平台保留完整字段与提示。
//  · mock     模拟模式：不真实发送，验证码留在服务端可 peek（联调 / 回归）
//  · webhook  自定义 HTTP：POST JSON 到任意接码平台 / 自建网关（最通用，推荐）
//  · yunpian / sms253 / submail / luosimao：纯 HTTP 接口，按官方文档实发
//  · aliyun / tencent / huawei / twilio：SDK 接入预留（字段齐全，sendSms 明确提示「尚未接入」）
// 配置存 config.json 的 sms 键：{ enabled, provider, codeLen, ttlSec, resendSec, p: {服务商字段} }
// 早期平铺字段（webhookUrl / signName / templateCode …）读取时自动并入 p，保持向后兼容。
// ===========================================================================

// 服务商模板：key/label/group/desc/sdk/fields；fields[].type ∈ text | password | textarea
const SMS_PROVIDER_TEMPLATES = [
  {
    key: 'mock', label: '模拟模式', group: '测试', sdk: false,
    desc: '不真实发送短信，验证码保留在服务端「模拟发件箱」，用于未接入平台时的联调与自动化回归。',
    fields: [],
  },
  {
    key: 'webhook', label: '自定义 Webhook', group: '通用（推荐）', sdk: false,
    desc: '向指定地址 POST JSON，可对接任意接码平台或自建短信网关；支持 HMAC-SHA256 签名头。',
    fields: [
      { key: 'webhookUrl', label: 'Webhook 地址', type: 'text', required: true, placeholder: 'https://sms.example.com/send' },
      { key: 'webhookSecret', label: '签名密钥（可选）', type: 'password', secret: true, help: '填写后按 HMAC-SHA256(密钥, 请求体) 生成 X-Sign 请求头' },
      { key: 'webhookHeaders', label: '附加请求头', type: 'textarea', placeholder: 'Authorization: Bearer xxxxx', help: '每行一个「Key: Value」' },
    ],
  },
  {
    key: 'yunpian', label: '云片网', group: '国内 HTTP', sdk: false,
    desc: 'sms.yunpian.com：填了模板编号走模板接口（变量 #code# / #app#），未填则按纯文本发送。',
    fields: [
      { key: 'apiKey', label: 'APIKEY', type: 'password', secret: true, required: true, placeholder: '云片后台获取的 APIKEY' },
      { key: 'templateCode', label: '模板编号 tpl_id（可选）', type: 'text', placeholder: '例如 1234567' },
      { key: 'signName', label: '短信签名（纯文本发送时使用）', type: 'text', placeholder: '例如 三角咀算力实验室' },
    ],
  },
  {
    key: 'sms253', label: '253 云通讯', group: '国内 HTTP', sdk: false,
    desc: 'smssh1.253.com：账号 + 密码（服务端自动做 MD5），正文需自带【签名】。',
    fields: [
      { key: 'account', label: '账号', type: 'text', required: true, placeholder: '例如 N1234567' },
      { key: 'apiPassword', label: '密码', type: 'password', secret: true, required: true, help: '服务端自动 MD5，无需自行加密' },
    ],
  },
  {
    key: 'submail', label: '赛邮 Submail', group: '国内 HTTP', sdk: false,
    desc: 'api-v4.mysubmail.com：填了模板 Project 走 xsend（变量 code / app），未填则按内容发送。',
    fields: [
      { key: 'appId', label: 'AppID', type: 'text', required: true },
      { key: 'appKey', label: 'AppKey（签名）', type: 'password', secret: true, required: true, help: '作为 signature 提交，需在 Submail 后台开启 appkey 直接验证' },
      { key: 'projectId', label: '短信模板 Project（可选）', type: 'text', placeholder: '例如 1a2b3c' },
    ],
  },
  {
    key: 'luosimao', label: '螺丝帽', group: '国内 HTTP', sdk: false,
    desc: 'sms-api.luosimao.com：使用 API Key 做 Basic 认证，正文需自带【签名】。',
    fields: [
      { key: 'apiKey', label: 'API KEY', type: 'password', secret: true, required: true, placeholder: '形如 key-xxxxxxxx' },
    ],
  },
  {
    key: 'aliyun', label: '阿里云短信', group: 'SDK（预留）', sdk: true,
    desc: '字段已备齐，服务端补 @alicloud/dysmsapi SDK 调用后即可启用。',
    fields: [
      { key: 'accessKeyId', label: 'AccessKey ID', type: 'text', required: true },
      { key: 'accessKeySecret', label: 'AccessKey Secret', type: 'password', secret: true, required: true },
      { key: 'signName', label: '短信签名', type: 'text', required: true, placeholder: '例如 三角咀算力实验室' },
      { key: 'templateCode', label: '模板 CODE', type: 'text', required: true, placeholder: '例如 SMS_123456789' },
      { key: 'region', label: '接入区域', type: 'text', placeholder: '默认 cn-hangzhou' },
    ],
  },
  {
    key: 'tencent', label: '腾讯云短信', group: 'SDK（预留）', sdk: true,
    desc: '字段已备齐，服务端补 tencentcloud-sdk-nodejs 调用后即可启用。',
    fields: [
      { key: 'secretId', label: 'SecretId', type: 'text', required: true },
      { key: 'secretKey', label: 'SecretKey', type: 'password', secret: true, required: true },
      { key: 'sdkAppId', label: 'SDKAppID', type: 'text', required: true, placeholder: '例如 1400000000' },
      { key: 'signName', label: '短信签名', type: 'text', required: true },
      { key: 'templateCode', label: '模板 ID', type: 'text', required: true, placeholder: '例如 1234567' },
      { key: 'region', label: '接入区域', type: 'text', placeholder: '默认 ap-guangzhou' },
    ],
  },
  {
    key: 'huawei', label: '华为云短信', group: 'SDK（预留）', sdk: true,
    desc: '字段已备齐，服务端补华为云 SDK 调用后即可启用。',
    fields: [
      { key: 'appKey', label: 'App Key', type: 'text', required: true },
      { key: 'appSecret', label: 'App Secret', type: 'password', secret: true, required: true },
      { key: 'sender', label: '通道号', type: 'text', required: true, placeholder: '例如 10690300xxxx' },
      { key: 'signName', label: '短信签名', type: 'text', required: true },
      { key: 'templateId', label: '模板 ID', type: 'text', required: true },
      { key: 'endpoint', label: '服务地址', type: 'text', placeholder: '默认 https://smsapi.cn-north-4.myhuaweicloud.com' },
    ],
  },
  {
    key: 'twilio', label: 'Twilio（国际）', group: 'SDK（预留）', sdk: true,
    desc: '字段已备齐，服务端补 twilio SDK 调用后即可启用（发送国际号码）。',
    fields: [
      { key: 'accountSid', label: 'Account SID', type: 'text', required: true },
      { key: 'authToken', label: 'Auth Token', type: 'password', secret: true, required: true },
      { key: 'fromNumber', label: '发送号码', type: 'text', required: true, placeholder: '例如 +12025550123' },
    ],
  },
];

const SMS_PROVIDER_KEYS = SMS_PROVIDER_TEMPLATES.map(t => t.key);
// 所有服务商字段名的并集：用于把早期平铺配置并入 p，并在保存时清理旧键
const SMS_FIELD_KEYS = Array.from(new Set(SMS_PROVIDER_TEMPLATES.reduce((a, t) => a.concat(t.fields.map(f => f.key)), [])));

function smsTemplate(key) {
  return SMS_PROVIDER_TEMPLATES.find(t => t.key === key) || SMS_PROVIDER_TEMPLATES[0];
}
function smsFieldLabel(tpl, key) {
  const f = (tpl.fields || []).find(x => x.key === key);
  return f ? f.label : key;
}

function smsConfig() {
  const c = (serverConfig && serverConfig.sms) || {};
  const p = Object.assign({}, c.p || {});
  // 兼容早期把 webhookUrl / signName / templateCode 等直接平铺在 sms 下的写法
  for (const k of SMS_FIELD_KEYS) if (p[k] === undefined && c[k] !== undefined) p[k] = String(c[k] || '');
  return {
    enabled: !!c.enabled,
    authEnabled: !!c.authEnabled,          // 手机验证码登录/注册/找回密码 总开关（独立于服务商就绪状态）
    provider: SMS_PROVIDER_KEYS.includes(c.provider) ? c.provider : 'mock',
    codeLen: Math.min(8, Math.max(4, parseInt(c.codeLen, 10) || 6)),
    ttlSec: Math.min(1800, Math.max(60, parseInt(c.ttlSec, 10) || 600)),
    resendSec: Math.min(600, Math.max(10, parseInt(c.resendSec, 10) || 60)),
    p,
  };
}
// 校验某服务商的必填字段是否齐全，返回缺失字段 key 列表
function smsMissingFields(key, p) {
  return (smsTemplate(key).fields || []).filter(f => f.required && !String(p[f.key] || '').trim()).map(f => f.key);
}
// 短信服务是否就绪（未启用 / 缺关键配置 / 未接入 SDK → 不可用；调用方据此决定是否强制验证码）
function isSmsReady() {
  const c = smsConfig();
  if (!c.enabled) return false;
  const t = smsTemplate(c.provider);
  if (t.key === 'mock') return true;
  if (t.sdk) return false;                    // SDK 服务商尚未接入
  if (smsMissingFields(t.key, c.p).length) return false;
  if (t.key === 'webhook') return /^https?:\/\//i.test(String(c.p.webhookUrl || ''));
  return true;
}
// 手机验证码登录/注册/找回密码 总开关：只看后台开关，不等服务商真正接入（模拟模式即可联调全流程）
function phoneAuthOn() {
  const c = smsConfig();
  return !!(c.enabled && c.authEnabled);
}
// ===== 充值 / 支付（框架版：后台开关 + 微信/支付宝模板 + 模拟支付流程；对接真实接口后即插即用） =====
const PAY_CHANNEL_TEMPLATES = [
  {
    key: 'wechat', label: '微信支付', sdk: true,
    desc: '对接微信支付（JSAPI / Native）。当前为预留模板：字段可先填好备用，真实扣款需在服务端接入微信支付 SDK。',
    fields: [
      { key: 'appId', label: 'AppID（公众号/小程序）', type: 'text', required: true },
      { key: 'mchId', label: '商户号 mchId', type: 'text', required: true },
      { key: 'apiV3Key', label: 'APIv3 密钥', type: 'password', secret: true, required: true },
      { key: 'notifyUrl', label: '支付回调地址 notifyUrl', type: 'text', placeholder: 'https://你的域名/api/recharge/notify/wechat' },
    ],
  },
  {
    key: 'alipay', label: '支付宝', sdk: true,
    desc: '对接支付宝（当面付 / 手机网站支付）。当前为预留模板。',
    fields: [
      { key: 'appId', label: 'AppID', type: 'text', required: true },
      { key: 'privateKey', label: '应用私钥', type: 'password', secret: true, required: true },
      { key: 'alipayPublicKey', label: '支付宝公钥', type: 'password', secret: true },
      { key: 'notifyUrl', label: '回调地址 notifyUrl', type: 'text' },
    ],
  },
];
function rechargeCfg() {
  const c = (serverConfig && serverConfig.recharge) || {};
  const ch = c.channels || {};
  const norm = (key) => {
    const t = PAY_CHANNEL_TEMPLATES.find(x => x.key === key) || { fields: [] };
    const src = ch[key] || {};
    const fields = {};
    (t.fields || []).forEach(f => { fields[f.key] = String(src[f.key] || ''); });
    return { enabled: src.enabled === undefined ? true : !!src.enabled, fields };
  };
  return {
    enabled: !!c.enabled,
    minAmount: Math.max(1, parseFloat(c.minAmount) || 1),
    maxAmount: Math.min(100000, parseFloat(c.maxAmount) || 20000),
    channels: { wechat: norm('wechat'), alipay: norm('alipay') },
  };
}
function rechargeOn() { const c = (serverConfig && serverConfig.recharge) || {}; return !!c.enabled; }
const RECHARGE_FILE = path.join(DATA_DIR, 'recharge_orders.json');
let rechargeOrdersCache = null;
function rechargeOrders() {
  if (rechargeOrdersCache) return rechargeOrdersCache;
  try { rechargeOrdersCache = JSON.parse(fs.readFileSync(RECHARGE_FILE, 'utf8')); } catch (e) { rechargeOrdersCache = []; }
  if (!Array.isArray(rechargeOrdersCache)) rechargeOrdersCache = [];
  return rechargeOrdersCache;
}
function saveRechargeOrders() { saveJSON(RECHARGE_FILE, rechargeOrders()); }
// ─── 全量备份辅助（第三十八轮：一键迁移级备份，覆盖全部配置与数据）───
// 自动发现根目录中「除已知数据文件外」的其它 .json 数据文件
// （向前兼容：日后新增数据文件也一并备份，无需改备份逻辑）
// 递归扫描整个数据目录，捕获「已知文件之外」的全部数据文件（含子目录、任何扩展名），
// 保证一键迁移级全量备份不会遗漏任何未来新增的数据文件 / 子目录。
// 排除：已知结构化文件、notice-files（由 binaryFiles 单独处理）、以及自生成的输出目录 backups/reports/logs。
// 每个文件按相对路径存入，文本类解析为 json/text，二进制以 base64 内联，恢复时原样落盘。
function collectExtraDataFiles() {
  const known = new Set([
    path.basename(USERS_FILE), path.basename(TOURNAMENTS_FILE), path.basename(ADMIN_FILE),
    path.basename(CONFIG_FILE), path.basename(OPERATION_LOG_FILE), path.basename(TOURNAMENT_HISTORY_FILE),
    path.basename(LOCAL_FLOW_FILE), path.basename(RECHARGE_FILE), path.basename(STORES_FILE),
    path.basename(ASSET_RECORD_FILE),
  ]);
  const EXCLUDE_DIRS = new Set(['backups', 'reports', 'logs', 'notice-files']);
  const TEXT_EXT = new Set(['.json', '.txt', '.csv', '.log', '.md', '.yaml', '.yml', '.ini', '.conf', '.xml', '.html', '.css', '.js']);
  const out = {};
  function walk(dir, rel) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const e of entries) {
      const rel2 = rel ? rel + '/' + e.name : e.name;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (EXCLUDE_DIRS.has(e.name)) continue;
        walk(full, rel2);
      } else if (e.isFile()) {
        const base = e.name;
        if (known.has(base)) continue;                 // 已知结构化文件走专用字段，避免重复
        if (/\.(bak|tmp|swp|old|corrupt-[0-9]+)$/i.test(base)) continue; // 跳过临时 / 备份 / 损坏留证产物
        try {
          const buf = fs.readFileSync(full);
          const ext = path.extname(base).toLowerCase();
          if (TEXT_EXT.has(ext)) {
            const text = buf.toString('utf8');
            if (ext === '.json') {
              try { out[rel2] = { type: 'json', data: JSON.parse(text) }; }
              catch (_) { out[rel2] = { type: 'text', data: text }; }
            } else {
              out[rel2] = { type: 'text', data: text };
            }
          } else {
            out[rel2] = { type: 'binary', mime: NOTICE_FILE_MIME[ext] || 'application/octet-stream', size: buf.length, data: buf.toString('base64') };
          }
        } catch (e2) {}
      }
    }
  }
  walk(DATA_DIR, '');
  return out;
}
// 把二进制素材（公告图片 / 附件）以 base64 内联，保证单文件即可完整迁移
function collectBinaryFiles() {
  const out = [];
  try {
    const dir = NOTICE_FILE_DIR;
    if (fs.existsSync(dir)) {
      const list = fs.readdirSync(dir).filter(f => {
        try { return fs.statSync(path.join(dir, f)).isFile(); } catch (e) { return false; }
      });
      for (const f of list) {
        try {
          const full = path.join(dir, f);
          const buf = fs.readFileSync(full);
          out.push({
            rel: 'notice-files/' + f,
            mime: NOTICE_FILE_MIME[path.extname(f).toLowerCase()] || 'application/octet-stream',
            size: buf.length,
            data: buf.toString('base64'),
          });
        } catch (e) {}
      }
    }
  } catch (e) {}
  return out;
}
// 组装「一键迁移级」全量备份载荷（含充值订单 / 公告素材 / 整个数据目录的其它数据文件）
// 关键：先 flushAllData() 落盘，再从磁盘读取已知结构化文件（权威持久态），
// 确保全量且无「内存/磁盘漂移」，外加递归扫描的 extraFiles 兜底任何未知/未来数据。
function assembleFullBackup() {
  flushAllData();
  return reportTools.buildBackupPayload({
    config: loadJSON(CONFIG_FILE, serverConfig),
    admins: loadJSON(ADMIN_FILE, admins),
    users: loadJSON(USERS_FILE, users),
    tournaments: loadJSON(TOURNAMENTS_FILE, tournaments),
    tournamentHistory: loadJSON(TOURNAMENT_HISTORY_FILE, tournamentHistory),
    operationLogs: loadJSON(OPERATION_LOG_FILE, operationLogs),
    localFlow: loadJSON(LOCAL_FLOW_FILE, localFlow),
    rechargeOrders: loadJSON(RECHARGE_FILE, rechargeOrders()),
    stores: loadJSON(STORES_FILE, stores), // 多门店核心数据（与 users/tournaments 同级，单独结构化备份）
    assetRecords: loadJSON(ASSET_RECORD_FILE, assetRecords), // 资产变动流水（台账，迁移级完整还原）
    extraFiles: collectExtraDataFiles(),   // 递归扫描整个数据目录（含子目录）
    binaryFiles: collectBinaryFiles(),     // 公告素材（保持兼容）
  });
}
// 充值到账：加余额 + 记流水（含订单号/渠道，便于与充值订单、账单互查）+ 广播（order.status 需为 pending，由调用方保证）
function rechargeCredit(order, adminMe) {
  const user = users.find(u => u.id === order.userId);
  if (!user) return false;
  const _store = order.storeId || MAIN_STORE_ID;
  addStoreBalance(user, _store, order.amount);
  addUserTransaction(user, {
    type: 'recharge', amount: order.amount,
    storeId: _store, assetType: ASSET_TYPE.STORE_BALANCE,
    desc: '在线充值（' + (order.channel === 'wechat' ? '微信支付' : '支付宝') + (order.mode === 'mock' ? ' · 模拟' : '') + '）订单 ' + order.id,
    // 流水操作人：管理员手动确认 = 管理员；用户自助支付 = 用户本人
    operator: adminMe ? (adminMe.username + '（管理员确认）') : '用户自助',
    orderId: order.id, channel: order.channel || '',
  });
  saveUsers();
  broadcastAccountUpdated();
  logOperation(adminMe || user, 'recharge_paid', {
    targetUser: { id: user.id, nickname: user.nickname },
    context: '充值 ¥' + order.amount + ' 到账（' + (order.channel === 'wechat' ? '微信' : '支付宝') + ' · ' + (order.mode === 'mock' ? '模拟' : '接口') + ' · 订单 ' + order.id + '）',
    meta: { orderId: order.id, channel: order.channel || '', amount: order.amount, mode: order.mode || '', confirmedBy: adminMe ? (adminMe.username + '（管理员）') : '用户自助', storeId: _store, balanceAfter: getStoreBalance(user, _store) },
  });
  return true;
}
function isValidPhone(s) { return /^1\d{10}$/.test(String(s == null ? '' : s).trim()); }
function maskPhone(p) {
  const s = String(p == null ? '' : p).trim();
  return /^\d{11}$/.test(s) ? s.slice(0, 3) + '****' + s.slice(7) : s;
}
function maskEmail(e) {
  const s = String(e == null ? '' : e).trim();
  const at = s.indexOf('@');
  if (at <= 0) return s;
  const name = s.slice(0, at), domain = s.slice(at);
  return (name.length <= 2 ? name.slice(0, 1) + '***' : name.slice(0, 2) + '***') + domain;
}

// 模拟模式下的「发件箱」：保留最近 50 条，便于联调与自动化回归校验验证码
const smsOutbox = [];

// 组装某服务商的发送请求（纯函数，便于「预览请求」与单测；不发起网络调用）
function buildSmsRequest(key, p, ctx) {
  const phone = String(ctx.phone || '');
  const text = String(ctx.text || '');
  const code = String(ctx.code || '');
  const club = serverConfig.clubName || '智竞俱乐部';
  const asJson = (url, headers, obj) => ({
    url, method: 'POST',
    headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}),
    body: JSON.stringify(obj),
  });
  const asForm = (url, headers, obj) => ({
    url, method: 'POST',
    headers: Object.assign({ 'Content-Type': 'application/x-www-form-urlencoded' }, headers || {}),
    body: new URLSearchParams(obj).toString(),
  });

  if (key === 'webhook') {
    const bodyText = JSON.stringify({
      phone, code, text, signName: p.signName || '', templateCode: p.templateCode || '', clubName: club,
    });
    const headers = { 'Content-Type': 'application/json' };
    String(p.webhookHeaders || '').split(/\r?\n/).forEach(line => {
      const i = line.indexOf(':');
      if (i > 0) headers[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    });
    if (p.webhookSecret) headers['X-Sign'] = crypto.createHmac('sha256', String(p.webhookSecret)).update(bodyText).digest('hex');
    return { url: String(p.webhookUrl || ''), method: 'POST', headers, body: bodyText };
  }
  if (key === 'yunpian') {
    if (p.templateCode) {
      return asForm('https://sms.yunpian.com/v2/sms/tpl_single_send.json', {}, {
        apikey: p.apiKey, mobile: phone, tpl_id: p.templateCode,
        tpl_value: `#code#=${code}&#app#=${club}`,
      });
    }
    return asForm('https://sms.yunpian.com/v2/sms/single_send.json', {}, { apikey: p.apiKey, mobile: phone, text });
  }
  if (key === 'sms253') {
    return asJson('http://smssh1.253.com/msg/v1/send/json', {}, {
      account: p.account,
      password: crypto.createHash('md5').update(String(p.apiPassword || '')).digest('hex'),
      msg: text, phone, report: true,
    });
  }
  if (key === 'submail') {
    const base = { appid: p.appId, to: phone, signature: p.appKey };
    if (p.projectId) return asJson('https://api-v4.mysubmail.com/sms/xsend', {}, Object.assign({}, base, { project: p.projectId, vars: JSON.stringify({ code, app: club }) }));
    return asJson('https://api-v4.mysubmail.com/sms/send', {}, Object.assign({}, base, { content: text }));
  }
  if (key === 'luosimao') {
    const auth = 'Basic ' + Buffer.from('api:' + String(p.apiKey || '')).toString('base64');
    return asForm('https://sms-api.luosimao.com/v1/send.json', { Authorization: auth }, { mobile: phone, message: text });
  }
  return null;
}

// 解析各服务商响应，成功返回 null，失败返回可读错误文案
function smsResponseError(key, http, json, text) {
  const raw = String(text || '').slice(0, 200);
  try {
    if (key === 'yunpian') return (json && Number(json.code) === 0) ? null : ((json && (json.msg || json.detail)) || raw || `HTTP ${http}`);
    if (key === 'sms253') return (json && String(json.code) === '0') ? null : ((json && (json.errorMsg || json.msg)) || raw || `HTTP ${http}`);
    if (key === 'submail') return (json && (json.status === 'success' || Number(json.code) === 0)) ? null : ((json && (json.msg || json.message)) || raw || `HTTP ${http}`);
    if (key === 'luosimao') return (json && (json.error === 0 || json.error === '0')) ? null : ((json && json.msg) || raw || `HTTP ${http}`);
  } catch (e) { /* 响应结构异常 → 退回 HTTP 状态判断 */ }
  return (http >= 200 && http < 300) ? null : (raw || `HTTP ${http}`);
}

// 发送短信。返回 Promise<{ ok, error?, mock?, dryRun?, preview?, info? }>
// opts.dryRun = true 时只回显「将要发送的请求」，不真正调用（用于后台预览与联调）
async function sendSms(phone, text, code, opts) {
  const c = smsConfig();
  const t = smsTemplate(c.provider);
  const dry = !!(opts && opts.dryRun);
  if (!c.enabled && !dry) {
    return { ok: false, error: '短信服务未启用：请管理员在「系统设置 → 短信验证码服务」中配置并启用后重试' };
  }
  // ① 模拟模式：不真实发送，只记录（供联调 / 回归读取验证码）
  if (t.key === 'mock') {
    if (dry) return { ok: true, dryRun: true, preview: { provider: t.label, to: maskPhone(phone), text: String(text || '') } };
    smsOutbox.unshift({ phone: String(phone), text: String(text || ''), code: String(code || ''), at: new Date().toISOString() });
    if (smsOutbox.length > 50) smsOutbox.length = 50;
    console.log(`[SMS·mock] → ${phone}：${text}`);
    return { ok: true, mock: true, text: String(text || '') };
  }
  // ② SDK 服务商（阿里云 / 腾讯云 / 华为云 / Twilio）：字段已备齐，待补 SDK
  if (t.sdk) {
    return { ok: false, error: `短信服务商「${t.label}」尚未接入：请在服务端 sendSms() 中补齐该服务商 SDK 调用，或改用「自定义 Webhook」「云片」「253」等 HTTP 服务商` };
  }
  const miss = smsMissingFields(t.key, c.p);
  if (miss.length) {
    return { ok: false, error: `短信服务未配置完整：请填写 ${miss.map(k => smsFieldLabel(t, k)).join('、')}` };
  }
  const req = buildSmsRequest(t.key, c.p, { phone, text, code });
  if (!req || !/^https?:\/\//i.test(String(req.url || ''))) {
    return { ok: false, error: '短信服务地址无效：请检查服务商配置（地址需以 http/https 开头）' };
  }
  // ③ 预览模式：回显请求（敏感头做掩码），便于后台核对
  if (dry) {
    const headers = Object.assign({}, req.headers);
    Object.keys(headers).forEach(k => { if (/authorization|sign|key|secret|token/i.test(k)) headers[k] = '***'; });
    return { ok: true, dryRun: true, preview: { provider: t.label, url: req.url, method: req.method, headers, body: req.body } };
  }
  // ④ 真实发送（15 秒超时）
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 15000);
  try {
    const r = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body, signal: ctl.signal });
    const txt = await r.text().catch(() => '');
    let j = null;
    try { j = JSON.parse(txt); } catch (e) { /* 非 JSON 响应：按 HTTP 状态判断 */ }
    const err = smsResponseError(t.key, r.status, j, txt);
    if (err) return { ok: false, error: `${t.label} 返回失败（HTTP ${r.status}）：${String(err).slice(0, 200)}` };
    return { ok: true, info: String(txt).slice(0, 200) };
  } catch (e) {
    return { ok: false, error: '调用短信服务失败：' + (e && e.name === 'AbortError' ? '请求超时（15 秒）' : (e && e.message) || e) };
  } finally {
    clearTimeout(timer);
  }
}

// 手机验证码：内存存储（重启清空）；有效期 10 分钟、60 秒重发限频
const phoneCodes = new Map(); // phone -> { code, expires, lastSent, purpose }
// 管理员「验证码登录」失败计数（防暴力猜 6 位码）：'via:account' -> { n, until }
const adminCodeLoginFails = new Map();

// 验证码用途文案（与邮箱用途一一对应，便于两端提示保持一致）
const PHONE_CODE_PURPOSE = {
  register: { title: '注册验证码', action: '完成注册' },
  reset: { title: '找回密码验证码', action: '找回密码' },
  login: { title: '手机号登录验证码', action: '手机验证码登录' },
  bind: { title: '绑定手机号验证码', action: '绑定手机号' },
  unbind: { title: '解绑手机号验证码', action: '解绑手机号' },
  'bind-old': { title: '更换手机号身份验证码', action: '验证当前手机号以更换手机号' },
  'verify-for-email': { title: '身份验证码', action: '验证手机号身份以更换邮箱' },
  'admin-bind': { title: '管理员绑定手机验证码', action: '绑定管理员手机号' },
  'admin-unbind': { title: '管理员解绑手机验证码', action: '解绑管理员手机号' },
  'admin-bind-old': { title: '更换管理员手机身份验证码', action: '验证当前手机号以更换管理员手机号' },
  'admin-verify-for-email': { title: '身份验证码', action: '验证手机号身份以更换管理员邮箱' },
  // 管理员「验证码登录」后台（免密码）
  'admin-login': { title: '管理员登录验证码', action: '验证码登录管理后台' },
  'super-privilege': { title: '超管身份验证码', action: '验证超级管理员身份以执行敏感操作' },
};
// （邮箱侧用途文案统一在 EMAIL_CODE_PURPOSE 一处维护，见文件上方定义）
// 未登记用途的兜底文案：中性，避免落到「注册」造成内容张冠李戴
const PHONE_CODE_FALLBACK = { title: '短信验证码', action: '完成身份验证' };
function phoneCodeMeta(purpose) {
  const m = PHONE_CODE_PURPOSE[purpose];
  if (m) return m;
  console.warn('[!] 未登记的短信验证码用途：' + purpose + '（请在 PHONE_CODE_PURPOSE 中补充文案）');
  return PHONE_CODE_FALLBACK;
}

function genSmsCode() {
  const n = smsConfig().codeLen;
  let s = '';
  for (let i = 0; i < n; i++) s += Math.floor(Math.random() * 10);
  return s;
}

// 签发并发送手机验证码。返回 Promise<{ ok, error?, mock? }>
async function issuePhoneCode(phone, purpose) {
  phone = String(phone == null ? '' : phone).trim();
  if (!isValidPhone(phone)) return { ok: false, error: '请输入正确的 11 位手机号' };
  const c = smsConfig();
  const now = Date.now();
  const rec = phoneCodes.get(phone);
  if (rec && rec.lastSent && (now - rec.lastSent) < c.resendSec * 1000) {
    const wait = Math.ceil((c.resendSec * 1000 - (now - rec.lastSent)) / 1000);
    return { ok: false, error: `请 ${wait} 秒后再发送验证码` };
  }
  const meta = phoneCodeMeta(purpose);
  const code = genSmsCode();
  const text = smsCodeText(meta, code, c.ttlSec);
  const r = await sendSms(phone, text, code);
  if (!r.ok) return { ok: false, error: '验证码短信发送失败：' + (r.error || '请检查短信服务配置') };
  // 只有发送成功才落库，避免「发不出去却占用了重发间隔」
  phoneCodes.set(phone, { code, expires: now + c.ttlSec * 1000, lastSent: now, purpose });
  return { ok: true, mock: !!r.mock };
}

function verifyPhoneCode(phone, code, purpose) {
  phone = String(phone == null ? '' : phone).trim();
  const rec = phoneCodes.get(phone);
  if (!rec) return { ok: false, error: '请先获取验证码' };
  if (rec.expires < Date.now()) { phoneCodes.delete(phone); return { ok: false, error: '验证码已过期，请重新获取' }; }
  if (purpose && rec.purpose && rec.purpose !== purpose) return { ok: false, error: '验证码用途不匹配，请重新获取' };
  if (rec.code !== String(code == null ? '' : code).trim()) return { ok: false, error: '验证码错误' };
  return { ok: true };
}
function consumePhoneCode(phone) { phoneCodes.delete(String(phone == null ? '' : phone).trim()); }

// —— 渠道统一入口（email / phone），让两条链路共用同一套调用姿势 ——
function isChannelReady(channel) { return channel === 'phone' ? isSmsReady() : isEmailReady(); }
function verifyChannelCode(channel, account, code, purpose) {
  return channel === 'phone' ? verifyPhoneCode(account, code, purpose) : verifyEmailCode(account, code, purpose);
}
function consumeChannelCode(channel, account) {
  if (channel === 'phone') consumePhoneCode(account); else consumeEmailCode(account);
}
async function issueChannelCode(channel, account, purpose) {
  return channel === 'phone' ? issuePhoneCode(account, purpose) : issueEmailCode(account, purpose);
}
// 渠道中文名（提示文案用）
function channelLabel(channel) { return channel === 'phone' ? '手机号' : '邮箱'; }
// 该渠道在当前账号上的「已绑定值」（掩码显示用）
function maskedOf(channel, owner) {
  return channel === 'phone' ? maskPhone(owner && owner.phone) : maskEmail(owner && owner.email);
}
// 超管身份验证渠道「不可用 / 未就绪」的具体原因（可用时返回 ''）。
// 注意：「入口是否显示」与「能否真正收到码」是两件事——渠道只要已绑定就给出入口（与换绑一致），
// 服务未就绪时用本函数给出可执行的原因，而不是把入口整个藏掉（否则用户无从发现/无法走通流程）。
function superAuthChannelHint(channel, owner) {
  if (channel === 'phone') {
    if (!(owner && owner.phone)) return '当前管理员未绑定手机号，无法用手机验证码验证：请先到「系统设置 → 管理员管理」绑定手机号。';
    if (isSmsReady()) return '';
    const c = smsConfig();
    const t = smsTemplate(c.provider);
    if (!c.enabled) return '短信验证码服务未启用，无法发送手机验证码：请到「系统设置 → 📱 短信验证码服务」启用并配置。';
    if (t.sdk) return `当前短信服务商「${t.label}」为 SDK 预留、尚未接入，无法发送真实短信；请改用「自定义 Webhook」或 HTTP 直连服务商（云片网 / 253 / Submail / 螺丝帽），或先切到「模拟模式」联调。`;
    const miss = smsMissingFields(c.provider, c.p);
    if (miss.length) return '短信服务缺少必填项：' + miss.join('、') + '（「系统设置 → 📱 短信验证码服务」补全后即可用手机验证码验证）。';
    if (t.key === 'webhook') return '自定义 Webhook 地址无效（需以 http(s):// 开头）。';
    return '短信验证码服务尚未就绪，无法发送手机验证码。';
  }
  if (!(owner && owner.email)) return '当前管理员未绑定邮箱，无法用邮箱验证码验证：请先到「系统设置 → 管理员管理」绑定邮箱。';
  if (isEmailReady()) return '';
  const e = (serverConfig && serverConfig.email) || {};
  if (!e.enabled) return '邮件服务未启用，无法发送邮箱验证码：请到「系统设置 → 邮件服务」配置 SMTP 并启用。';
  return '邮件服务缺少必填项（SMTP 服务器 / 账号 / 密码），无法发送邮箱验证码。';
}
// 类型（选手账号 / 管理员）中文名
function ownerLabel(kind) { return kind === 'admin' ? '管理员' : '账号'; }
// 换绑两步验证（服务端强制）：先验证「当前已绑定渠道」的身份、签发一次性票据，再验证新值；
// 无票据一律拒绝，防凭证被盗后改绑接管。票据不再绑定具体渠道（field = email | phone），
// 因此「用邮箱验证码改手机号」「用手机验证码改邮箱」这类互补换绑共用同一套票据。
const IDENTITY_TICKET_TTL = 10 * 60 * 1000;
const EMAIL_CHANGE_TTL = IDENTITY_TICKET_TTL; // 兼容旧引用
const changeTickets = new Map(); // ticket -> { kind, ownerId, field, value, via, expires }

function issueChangeTicket(kind, ownerId, field, value, via) {
  const now = Date.now();
  for (const [k, v] of changeTickets) if (v.expires < now) changeTickets.delete(k);
  const ticket = genToken();
  changeTickets.set(ticket, {
    kind,
    ownerId,
    field,
    value: String(value == null ? '' : value).trim().toLowerCase(),
    via: via || field,
    expires: now + IDENTITY_TICKET_TTL,
  });
  return ticket;
}
function verifyChangeTicket(ticket, kind, ownerId, field, value) {
  ticket = String(ticket == null ? '' : ticket).trim();
  if (!ticket) return { ok: false, error: `更换${channelLabel(field)}前请先完成身份验证` };
  const rec = changeTickets.get(ticket);
  if (!rec) return { ok: false, error: '身份验证已失效或已使用，请重新验证' };
  if (rec.expires < Date.now()) { changeTickets.delete(ticket); return { ok: false, error: '身份验证已超时（10 分钟），请重新验证' }; }
  if (rec.kind !== kind || rec.ownerId !== ownerId) return { ok: false, error: '身份验证与当前账号不匹配，请重新验证' };
  if (field && rec.field !== field) return { ok: false, error: `身份验证用途不符（应为更换${channelLabel(field)}），请重新验证` };
  if (value && rec.value !== String(value).trim().toLowerCase()) return { ok: false, error: '身份验证已失效，请重新验证' };
  return { ok: true, rec };
}
function consumeChangeTicket(ticket) { if (ticket) changeTickets.delete(String(ticket).trim()); }

// —— 兼容旧调用（邮箱换绑）：等价于 field=email 的通用票据 ——
function issueEmailChangeTicket(kind, ownerId, email) { return issueChangeTicket(kind, ownerId, 'email', email, 'email'); }
function verifyEmailChangeTicket(ticket, kind, ownerId, email) { return verifyChangeTicket(ticket, kind, ownerId, 'email', email); }
function consumeEmailChangeTicket(ticket) { consumeChangeTicket(ticket); }

// 超级管理员「特权票据」：用于清空数据 / 查看或轮换 API 密钥 / 新增管理员等敏感操作的二次身份验证。
// 与换绑票据独立（不绑定具体字段），是「一次性使用权」：验证通过后签发，任何一次敏感操作消费后立即焚毁，
// 下一次操作必须重新验证身份（满足「确认通过后才能清空/查看/新增」）。
const SUPER_TICKET_TTL = 10 * 60 * 1000;
const superTickets = new Map(); // ticket -> { ownerId, via, expires, used }
function issueSuperTicket(ownerId, via) {
  const now = Date.now();
  for (const [k, v] of superTickets) if (v.expires < now) superTickets.delete(k);
  const ticket = genToken();
  superTickets.set(ticket, { ownerId, via, expires: now + SUPER_TICKET_TTL, used: false });
  return ticket;
}
// 校验并「用后即焚」：返回 ok 即已标记为已使用，调用方据此放行敏感操作。
function verifySuperTicket(ticket, ownerId) {
  ticket = String(ticket == null ? '' : ticket).trim();
  if (!ticket) return { ok: false, error: '请先完成超级管理员身份验证' };
  const rec = superTickets.get(ticket);
  if (!rec) return { ok: false, error: '身份验证已失效或已使用，请重新验证' };
  if (rec.expires < Date.now()) { superTickets.delete(ticket); return { ok: false, error: '身份验证已超时（10 分钟），请重新验证' }; }
  if (rec.used) { superTickets.delete(ticket); return { ok: false, error: '该身份验证已使用，请重新验证' }; }
  if (rec.ownerId !== ownerId) return { ok: false, error: '身份验证与当前账号不匹配，请重新验证' };
  rec.used = true;
  return { ok: true, via: rec.via };
}
// 从请求头或请求体取出特权票据（GET 用头，POST 用头或体皆可）
function consumeSuperTicketFromReq(req, body) {
  const h = req.headers && (req.headers['x-super-ticket'] || req.headers['X-Super-Ticket'] || req.headers['x_super_ticket']);
  const t = (h && String(h).trim()) || (body && body.superTicket) || '';
  return t;
}
// 统一校验入口：失败返回校验结果（含 error），成功返回 { ok:true }；调用方据此放行或返回 needSuperAuth
function gateSuperTicket(req, me, body) {
  const st = consumeSuperTicketFromReq(req, body);
  return verifySuperTicket(st, me.id);
}
// 「功能开关」类敏感操作的统一门禁规则（邮件服务 / 短信验证码服务 / 充值·支付 / 大额告警 一致）：
//  · 仅「原本关闭 → 本次点开启」免验证（保证首次配置与启用不被锁死）；
//  · 其余一律要求超管二次身份验证（已开启后关闭、修改参数、关闭状态下改参数）。
// 返回 true 表示「需要票据」。
function toggleNeedsTicket(wasEnabled, body) {
  // 回归测试专用开关：临时放开「功能开关类」门禁，避免测试辅助函数（如取票时临时开启邮件服务后还原）
  // 被自己的还原动作拦住。生产环境绝不设置；安全守卫 verify-super-auth.js 会显式关闭它以验证真实规则。
  if (process.env.POKER_CONFIG_AUTH_DISABLED === '1') return false;
  if (wasEnabled) return true;                 // 已开启：关闭 / 改参数都要验证
  return !(body && body.enabled);              // 未开启：只有「开启」这一次免验证
}
// 「定时报表 · 邮件推送」的字段级门禁（与功能开关类同规则）：
//  · 推送原本未开启 → 首次开启、或调整待用的收件人，都免验证（还没生效，无风险）；
//  · 推送已开启 → 关闭、或改动收件人，必须超管二次身份验证（防止账号被盗后把流水报表转发给外部邮箱）。
function reportMailNeedsTicket(prev, next) {
  if (process.env.POKER_CONFIG_AUTH_DISABLED === '1') return false;
  if (!prev.emailEnabled) return false;
  return next.emailEnabled !== true || String(next.emailTo || '') !== String(prev.emailTo || '');
}

// 大额操作实时告警：邮件优先 + 短信兜底，立即通知所有超级管理员（含 owner）。
// 阈值：充值 ≥ 1000 元，或发放门票 ≥ 10 张（月票 / 冠军卡同口径）。
const LARGE_RECHARGE_THRESHOLD = 1000; // 元（默认阈值）
const LARGE_TICKET_THRESHOLD = 10;     // 张（默认阈值）
// 大额告警开关与阈值（超管在「系统设置 → 大额操作告警」可调）：落库 serverConfig.largeOpAlert。
// 默认「开启」以保持既有行为；关闭后一律不发送（阈值判定也不触发）。
function largeOpCfg() {
  const c = (serverConfig && serverConfig.largeOpAlert) || {};
  const ra = Math.floor(Number(c.rechargeAmount));
  const tc = Math.floor(Number(c.ticketCount));
  return {
    enabled: c.enabled !== false,
    rechargeAmount: (Number.isFinite(ra) && ra > 0) ? ra : LARGE_RECHARGE_THRESHOLD,
    ticketCount: (Number.isFinite(tc) && tc > 0) ? tc : LARGE_TICKET_THRESHOLD,
  };
}
async function notifySuperAdminsLargeOp(title, lines, actorLabel) {
  if (!largeOpCfg().enabled) return { sent: 0, targets: 0, disabled: true }; // 开关关闭：一律不发送
  const supers = (admins || []).filter(a => a.isSuperAdmin || a.role === 'superadmin' || a.role === 'owner');
  if (!supers.length) return { sent: 0, targets: 0 };
  const clubName = serverConfig.clubName || '智竞俱乐部';
  const when = new Date().toLocaleString('zh-CN', { hour12: false });
  const subject = `【${clubName}】大额操作实时告警：${title}`;
  const text = `检测到大额操作，请管理员及时核对：\n` + lines.join('\n') + `\n操作人：${actorLabel || '未知'}\n时间：${when}`;
  const html = `<div style="max-width:480px;margin:0 auto;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#1f2937;">
    <div style="background:linear-gradient(135deg,#7f1d1d,#b91c1c);padding:16px 22px;border-radius:12px 12px 0 0;">
      <span style="color:#fff;font-size:17px;font-weight:700;">⚠️ 大额操作告警</span>
    </div>
    <div style="border:1px solid #fecaca;border-top:none;padding:22px;border-radius:0 0 12px 12px;">
      <h2 style="margin:0 0 10px;font-size:17px;color:#b91c1c;">${escapeHtml(title)}</h2>
      <p style="margin:0 0 10px;color:#374151;line-height:1.7;">${lines.map(l => escapeHtml(l)).join('<br>')}</p>
      <p style="margin:0;color:#6b7280;font-size:13px;">操作人：${escapeHtml(actorLabel || '未知')} · ${escapeHtml(when)}</p>
    </div>
  </div>`;
  let sent = 0;
  for (const a of supers) {
    if (a.email && isEmailReady()) {
      const r = await sendEmail({ to: a.email, subject, text, html });
      if (r.ok) sent++;
    }
    if (a.phone && isSmsReady()) {
      const smsText = `【${clubName}】大额操作告警：${title}。${lines[0] || ''} 操作人${actorLabel || '未知'}，请及时核对。`;
      const sr = await sendSms(a.phone, smsText, '');
      if (sr.ok) sent++;
    }
  }
  return { sent, targets: supers.length };
}

// 邮箱被换绑/解绑后向「原邮箱」发一封安全通知（发送失败不影响主流程）
function notifyEmailSecurityChange(oldEmail, newEmail, whoLabel) {
  if (!oldEmail) return;
  const clubName = serverConfig.clubName || '智竞俱乐部';
  const subject = `【${clubName}】账号邮箱变更通知`;
  const text = newEmail
    ? `您的${whoLabel}邮箱刚刚已由 ${oldEmail} 更换为 ${newEmail}。如非本人操作，请立即联系俱乐部管理员并修改密码。`
    : `您的${whoLabel}邮箱（${oldEmail}）刚刚已被解绑。如非本人操作，请立即联系俱乐部管理员并修改密码。`;
  const html = `<div style="max-width:480px;margin:0 auto;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#1f2937;">
    <div style="background:linear-gradient(135deg,#0f2557,#1b3a6b);padding:18px 24px;border-radius:12px 12px 0 0;">
      <span style="color:#f5d27a;font-size:18px;font-weight:700;">${escapeHtml(clubName)}</span>
    </div>
    <div style="border:1px solid #e5e7eb;border-top:none;padding:24px;border-radius:0 0 12px 12px;">
      <h2 style="margin:0 0 12px;font-size:18px;">账号邮箱变更通知</h2>
      <p style="margin:0 0 12px;color:#4b5563;line-height:1.6;">${escapeHtml(text)}</p>
      <p style="margin:0;color:#9ca3af;font-size:13px;">本邮件仅作安全提醒，请勿回复。</p>
    </div>
  </div>`;
  Promise.resolve(sendEmail({ to: oldEmail, subject, text, html }))
    .then(r => { if (r && r.ok) console.log(`[i] 邮箱变更安全通知已发送至原邮箱: ${oldEmail}`); })
    .catch(() => {});
}


// 手机号被换绑/解绑后向「原手机号」发一条安全提醒短信（发送失败不影响主流程）
function notifyPhoneSecurityChange(oldPhone, newPhone, user) {
  if (!oldPhone) return;
  if (!isSmsReady()) return;
  const clubName = serverConfig.clubName || '智竞俱乐部';
  const who = (user && user.nickname) ? user.nickname : '您的账号';
  const text = newPhone
    ? `【${clubName}】${who}的手机号刚刚已由 ${maskPhone(oldPhone)} 更换为 ${maskPhone(newPhone)}。如非本人操作，请立即联系管理员。`
    : `【${clubName}】${who}的手机号（${maskPhone(oldPhone)}）刚刚已被解绑。如非本人操作，请立即联系管理员。`;
  Promise.resolve(sendSms(oldPhone, text, '')).catch(() => {});
}

// 账号安全变更时向「已绑定邮箱」发一封提醒邮件（互补：换手机号也能在邮箱侧留痕）
function notifySecurityByEmail(user, subjectTail, text) {
  const to = String((user && user.email) || '').trim();
  if (!to || !isEmailReady()) return;
  const clubName = serverConfig.clubName || '智竞俱乐部';
  const subject = `【${clubName}】${subjectTail}`;
  const html = `<div style="max-width:480px;margin:0 auto;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#1f2937;">
    <div style="background:linear-gradient(135deg,#0f2557,#1b3a6b);padding:18px 24px;border-radius:12px 12px 0 0;">
      <span style="color:#f5d27a;font-size:18px;font-weight:700;">${escapeHtml(clubName)}</span>
    </div>
    <div style="border:1px solid #e5e7eb;border-top:none;padding:24px;border-radius:0 0 12px 12px;">
      <h2 style="margin:0 0 12px;font-size:18px;">${escapeHtml(subjectTail)}</h2>
      <p style="margin:0 0 12px;color:#4b5563;line-height:1.6;">${escapeHtml(text)}</p>
      <p style="margin:0;color:#9ca3af;font-size:13px;">本邮件仅作安全提醒，请勿回复。</p>
    </div>
  </div>`;
  Promise.resolve(sendEmail({ to, subject, text, html })).catch(() => {});
}
// 验证码邮件模板
function buildEmailCodeHtml(code, purpose) {
  const meta = emailCodeMeta(purpose);
  const title = meta.title;
  const clubName = serverConfig.clubName || '智竞俱乐部';
  return `<div style="max-width:480px;margin:0 auto;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#1f2937;">
    <div style="background:linear-gradient(135deg,#0f2557,#1b3a6b);padding:18px 24px;border-radius:12px 12px 0 0;">
      <span style="color:#f5d27a;font-size:18px;font-weight:700;">${escapeHtml(clubName)}</span>
    </div>
    <div style="border:1px solid #e5e7eb;border-top:none;padding:24px;border-radius:0 0 12px 12px;">
      <h2 style="margin:0 0 12px;font-size:18px;">${title}</h2>
      <p style="margin:0 0 16px;color:#4b5563;line-height:1.6;">您正在使用邮箱验证码${meta.action}，验证码如下：</p>
      <div style="font-size:28px;letter-spacing:8px;font-weight:700;color:#0f2557;background:#f3f4f6;padding:16px;text-align:center;border-radius:8px;">${code}</div>
      <p style="margin:16px 0 0;color:#9ca3af;font-size:13px;">验证码 10 分钟内有效。如非本人操作，请忽略本邮件，切勿泄露给他人。</p>
    </div>
  </div>`;
}

// 余额消费即时通知（fire-and-forget）
function notifyBalanceConsume(user, tx) {
  const amt = Number(tx.amount) || 0;
  const clubName = serverConfig.clubName || '智竞俱乐部';
  const change = (amt < 0 ? '-¥' : '+¥') + Math.abs(amt).toFixed(2);
  const time = reportTools.fmtTime(tx.createdAt);
  const text = `您的账户发生一笔余额变动：${tx.desc || ''}，变动金额 ${change}，当前余额 ¥${(Number(user.balance) || 0).toFixed(2)}。`;
  const html = `<div style="max-width:480px;margin:0 auto;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#1f2937;">
    <div style="background:linear-gradient(135deg,#0f2557,#1b3a6b);padding:18px 24px;border-radius:12px 12px 0 0;">
      <span style="color:#f5d27a;font-size:18px;font-weight:700;">${escapeHtml(clubName)}</span>
    </div>
    <div style="border:1px solid #e5e7eb;border-top:none;padding:24px;border-radius:0 0 12px 12px;">
      <h2 style="margin:0 0 12px;font-size:18px;">账户余额变动通知</h2>
      <p style="margin:0 0 16px;color:#4b5563;line-height:1.6;">您绑定的账户发生了一笔余额消费，详情如下：</p>
      <div style="background:#f9fafb;padding:16px;border-radius:8px;line-height:1.9;">
        <div><span style="color:#6b7280;">变动金额：</span><b style="color:${amt < 0 ? '#dc2626' : '#16a34a'};">${change}</b></div>
        <div><span style="color:#6b7280;">说明：</span>${escapeHtml(tx.desc || '-')}</div>
        <div><span style="color:#6b7280;">当前余额：</span>¥${(Number(user.balance) || 0).toFixed(2)}</div>
        <div><span style="color:#6b7280;">时间：</span>${escapeHtml(time)}</div>
      </div>
      <p style="margin:16px 0 0;color:#9ca3af;font-size:13px;">本邮件由系统自动发送，如非本人操作请及时联系管理员。</p>
    </div>
  </div>`;
  sendEmail({ to: user.email, subject: `【${clubName}】账户余额变动通知`, text, html });
}

// 用户订阅周/月报摘要 HTML
function buildUserDigestHtml(user, fromTs) {
  const clubName = serverConfig.clubName || '智竞俱乐部';
  const from = fromTs || 0;
  const txs = (user.transactions || []).filter(t => new Date(t.createdAt).getTime() >= from);
  let consume = 0, recharge = 0;
  txs.forEach(t => { const a = Number(t.amount) || 0; if (a < 0) consume += a; else if (a > 0) recharge += a; });
  consume = -consume;
  const tier = computeTier(user.history ? user.history.reduce((s, h) => s + (h.points || 0), 0) : 0);
  const rows = txs.slice(0, 15).map(t => {
    const a = Number(t.amount) || 0;
    const cls = a < 0 ? '#dc2626' : '#16a34a';
    const sign = a < 0 ? '-' : '+';
    const label = reportTools.TX_TYPE_LABELS[t.type] || t.type || '';
    return `<tr>
      <td style="padding:6px 8px;border-bottom:1px solid #f1f5f9;">${escapeHtml(label)}</td>
      <td style="padding:6px 8px;border-bottom:1px solid #f1f5f9;color:${cls};text-align:right;white-space:nowrap;">${sign}¥${Math.abs(a).toFixed(2)}</td>
      <td style="padding:6px 8px;border-bottom:1px solid #f1f5f9;color:#64748b;">${escapeHtml(t.desc || '')}</td>
      <td style="padding:6px 8px;border-bottom:1px solid #f1f5f9;color:#94a3b8;white-space:nowrap;">${escapeHtml(reportTools.fmtTime(t.createdAt))}</td>
    </tr>`;
  }).join('');
  const rangeTxt = from ? `${reportTools.fmtTime(new Date(from).toISOString())} 起` : '近期';
  return `<div style="max-width:560px;margin:0 auto;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#1f2937;">
    <div style="background:linear-gradient(135deg,#0f2557,#1b3a6b);padding:18px 24px;border-radius:12px 12px 0 0;">
      <span style="color:#f5d27a;font-size:18px;font-weight:700;">${escapeHtml(clubName)}</span>
    </div>
    <div style="border:1px solid #e5e7eb;border-top:none;padding:24px;border-radius:0 0 12px 12px;">
      <h2 style="margin:0 0 4px;font-size:18px;">${escapeHtml(user.nickname || '会员')}，您的账户摘要</h2>
      <p style="margin:0 0 16px;color:#9ca3af;font-size:13px;">统计区间：${rangeTxt}</p>
      <div style="display:flex;gap:12px;margin-bottom:16px;">
        <div style="flex:1;background:#f9fafb;padding:12px;border-radius:8px;"><div style="color:#6b7280;font-size:12px;">当前余额</div><div style="font-size:18px;font-weight:700;">¥${(Number(user.balance) || 0).toFixed(2)}</div></div>
        <div style="flex:1;background:#f9fafb;padding:12px;border-radius:8px;"><div style="color:#6b7280;font-size:12px;">门票 / 月票</div><div style="font-size:18px;font-weight:700;">${(Number(user.tickets) || 0)} / ${(Number(user.monthlyTickets) || 0)}</div></div>
      </div>
      <div style="display:flex;gap:12px;margin-bottom:16px;">
        <div style="flex:1;background:#f9fafb;padding:12px;border-radius:8px;"><div style="color:#6b7280;font-size:12px;">区间消费 / 充值</div><div style="font-size:18px;font-weight:700;color:#dc2626;">-¥${consume.toFixed(2)} <span style="color:#16a34a;">+¥${recharge.toFixed(2)}</span></div></div>
        <div style="flex:1;background:#f9fafb;padding:12px;border-radius:8px;"><div style="color:#6b7280;font-size:12px;">段位</div><div style="font-size:18px;font-weight:700;">${escapeHtml(tier.tierName || '')}</div></div>
      </div>
      <h3 style="margin:0 0 8px;font-size:15px;">${txs.length ? '近期流水' : '近期暂无流水'}</h3>
      ${txs.length ? `<table style="width:100%;border-collapse:collapse;font-size:13px;"><tr style="color:#94a3b8;text-align:left;"><th style="padding:6px 8px;">类型</th><th style="padding:6px 8px;text-align:right;">金额</th><th style="padding:6px 8px;">说明</th><th style="padding:6px 8px;">时间</th></tr>${rows}</table>` : '<p style="color:#9ca3af;">该区间内没有账户变动记录。</p>'}
      <p style="margin:16px 0 0;color:#9ca3af;font-size:13px;">本邮件由系统按您的订阅频率自动发送。</p>
    </div>
  </div>`;
}

// 定时清理过期验证码（每 5 分钟）
setInterval(function () {
  const now = Date.now();
  for (const [k, v] of emailCodes) if (v.expires < now) emailCodes.delete(k);
}, 5 * 60 * 1000);

// ─── 网络地址工具（二维码须用局域网可访问地址）───

// 收集本机所有可被局域网访问的 IPv4 地址
// 排除虚拟网卡名（VMware/VirtualBox/Hyper-V/Docker）与已知虚拟网段
function getLanIPs() {
  const nets = os.networkInterfaces();
  const list = [];
  for (const name of Object.keys(nets)) {
    const lower = name.toLowerCase();
    const isVirtualName = /vmnet|vethernet|virtual|docker|loopback|tap-|tunnel|vbox|wsl|hyper-v|default switch/i.test(lower);
    for (const net of nets[name]) {
      if (net.family !== 'IPv4' || net.internal) continue;
      list.push({ name, addr: net.address, virtual: isVirtualName });
    }
  }
  // 已知虚拟网段（VirtualBox host-only/NAT、Docker、Windows 移动热点等）
  const isKnownVirtualSeg = (addr) =>
    /^192\.168\.(56|99|137)\./.test(addr) ||
    /^172\.(1[6-9]|2[0-9]|3[01])\./.test(addr) ||
    /^10\.0\.2\./.test(addr) ||
    /^169\.254\./.test(addr);
  const physical = list.filter(c => !c.virtual && !isKnownVirtualSeg(c.addr));
  const fallback = list.filter(c => !c.virtual);
  return {
    physical: physical.map(c => c.addr),
    fallback: (fallback.length ? fallback : list).map(c => c.addr),
  };
}

// 获取本机可被局域网访问的 IPv4 地址（优先物理网卡 + 192.168 段）
function getLanIP() {
  const { physical, fallback } = getLanIPs();
  const pool = physical.length ? physical : fallback;
  return pool.find(a => /^192\.168\./.test(a)) || pool[0] || null;
}

// 二维码公共主机：Host 为本机地址时替换为局域网 IP，否则手机扫码会访问手机自身
function getPublicHost(req) {
  let host = (req && req.headers && req.headers.host) || '';
  host = String(host).replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  const hostname = host.split(':')[0].toLowerCase();
  const isLocal = !hostname || hostname === 'localhost' || hostname === '127.0.0.1' ||
    hostname === '0.0.0.0' || hostname === '::1' || hostname === '[::1]';
  if (!isLocal) return host; // 已是局域网/公网地址，直接用
  const ip = getLanIP();
  const port = host.split(':')[1] || PORT;
  return ip ? (ip + ':' + port) : host;
}

// ─── 扫码登录会话（内存，2 分钟有效）───

const qrSessions = new Map(); // loginId -> { status, userId, token, expiresAt }

function cleanupQRSessions() {
  const now = Date.now();
  for (const [id, s] of qrSessions) {
    if (s.expiresAt < now) qrSessions.delete(id);
  }
}
setInterval(cleanupQRSessions, 30000);

// ─── 比赛镜像操作 ───

function upsertMirror(t) {
  if (!t || !t.id) return;
  _respCache.clear();   // 赛事变化（类型 / 参赛者）会影响榜单口径
  const idx = tournaments.findIndex(x => x.id === t.id);
  const prevStatus = idx >= 0 ? tournaments[idx].status : null;
  if (idx >= 0) {
    const remoteTs = t._ts || 0;
    const localTs = tournaments[idx]._ts || 0;
    // 仅当远程版本不早于本地时应用；并以「合并」方式保留服务器侧更丰富的选手字段
    // （头像/昵称/手机号），避免管理端离线期间线上报名的选手头像被本地镜像覆盖丢失。
    if (remoteTs >= localTs) {
      const existingPlayers = new Map((tournaments[idx].players || []).map(p => [p.id, p]));
      const merged = { ...tournaments[idx], ...t, _ts: Math.max(localTs, remoteTs) };
      merged.players = (t.players || []).map(p => {
        const ex = existingPlayers.get(p.id);
        if (!ex) return p;
        // 入站镜像若缺失头像/昵称/手机号，沿用服务器已有值（以线上报名数据为准）
        return {
          ...ex, ...p,
          avatar: (p.avatar || ex.avatar || ''),
          name: (p.name || ex.name || ''),
          phone: (p.phone || ex.phone || ''),
        };
      });
      // 举办门店是「赛事 → 门店」的业务绑定，绝不能被入站镜像的空值（null/''）清掉：
      // 一旦丢失，报名扣票与赛事奖励都会回落到主店，导致资产发到错误门店。
      merged.storeId = merged.storeId || tournaments[idx].storeId || MAIN_STORE_ID;
      tournaments[idx] = merged;
    }
  } else {
    // 新赛事：显式落定归属门店（缺省主店），避免后续报名 / 发奖出现归属歧义
    if (!t.storeId) t.storeId = MAIN_STORE_ID;
    tournaments.push(t);
  }

  // 头像补全：线上用户（u_ 开头）若比赛中 player.avatar 为空，自动从 users 补齐
  // 这样大屏/管理端/选手端看到的头像始终与账号资料一致
  if (fillPlayerAvatars(tournaments.find(x => x.id === t.id))) {
    saveJSON(TOURNAMENTS_FILE, tournaments);
  }

  // 比赛结束 → 记录选手历史成绩（幂等，重复广播不会重复记录）
  if (t.status === 'finished' && prevStatus !== 'finished') {
    recordTournamentHistory(tournaments.find(x => x.id === t.id) || t);
  }
  saveJSON(TOURNAMENTS_FILE, tournaments);
}

// 把比赛中缺失头像的线上选手（u_ 开头）从 users 补齐，返回是否有改动
function fillPlayerAvatars(t) {
  if (!t || !Array.isArray(t.players)) return false;
  let changed = false;
  // 性能：用 Map 索引用户（原先 users.find 为 O(用户数)，万级用户 × 千级选手会退化成 O(n²)，启动要几十秒）
  const byId = userByIdMap();
  for (const p of t.players) {
    if (p.avatar) continue;
    if (!p.memberId || !String(p.memberId).startsWith('u_')) continue;
    const u = byId.get(p.memberId);
    if (u && u.avatar) { p.avatar = u.avatar; changed = true; }
  }
  return changed;
}

// 战绩详情 / 参赛名单：以「当前账号资料」覆盖快照里的昵称 / 头像（不改动快照本体，返回新数组）。
//  · 已注册账号（memberId 命中 users）：昵称 / 头像一律用当前资料——用户改过昵称/头像后，历史战绩、比赛详情、
//    管理端查看等所有地方都同步显示最新（满足「用户资料改了，历史比赛参赛选手信息也跟着变」）。
//  · 本地会员 / 已注销账号：保留快照原名，仅按昵称兜底补缺失头像。
function withStandingIdentity(list, fallbackPlayers) {
  if (!Array.isArray(list)) return list;
  const curById = new Map();   // 当前账号：id -> { nickname, avatar }
  const avatarByName = new Map();
  for (const u of users) {
    if (!u || !u.id) continue;
    const nm = String(u.nickname || '').trim();
    const av = String(u.avatar || '').trim();
    if (nm || av) curById.set(String(u.id), { nickname: nm, avatar: av });
    if (nm && av) avatarByName.set(nm, av);
  }
  // 快照 players 仅作「缺失头像」兜底来源，不覆盖当前账号资料
  for (const p of (Array.isArray(fallbackPlayers) ? fallbackPlayers : [])) {
    const nm = String((p && p.name) || '').trim();
    const av = String((p && p.avatar) || '').trim();
    if (nm && av && !avatarByName.has(nm)) avatarByName.set(nm, av);
  }
  return list.map(s => {
    if (!s) return s;
    const out = Object.assign({}, s);
    const cur = s.memberId ? curById.get(String(s.memberId)) : null;
    if (cur) {
      if (cur.nickname) out.name = cur.nickname;   // 昵称以当前账号为准
      if (cur.avatar) out.avatar = cur.avatar;     // 头像以当前账号为准
    } else if (!out.avatar) {
      const av = avatarByName.get(String(s.name || '').trim()) || '';
      if (av) out.avatar = av;
    }
    return out;
  });
}
// 兼容旧调用名（语义已升级为「同步身份」）
const withStandingAvatars = withStandingIdentity;

// 从镜像删除比赛（管理端删除比赛时同步，避免选手端一直看到已删除的比赛）
function deleteMirror(id) {
  if (!id) return;
  _respCache.clear();
  const before = tournaments.length;
  tournaments = tournaments.filter(x => x.id !== id);
  if (tournaments.length !== before) {
    saveJSON(TOURNAMENTS_FILE, tournaments);
    console.log(`[i] 镜像删除比赛: ${id}`);
  }
}

// 镜像对齐：用管理端全量快照清理镜像中已不存在的比赛（删除广播丢失时的兜底）
function alignMirror(snapshotIds) {
  if (!Array.isArray(snapshotIds) || !snapshotIds.length) return; // 空快照不清理，保护已有镜像
  const idSet = new Set(snapshotIds);
  const before = tournaments.length;
  tournaments = tournaments.filter(t => idSet.has(t.id));
  if (tournaments.length !== before) {
    saveJSON(TOURNAMENTS_FILE, tournaments);
    console.log(`[i] 镜像对齐: 清理 ${before - tournaments.length} 场已删除的比赛`);
  }
}

function rebroadcastTournament(t) {
  t._ts = Date.now();
  upsertMirror(t);
  broadcast({ type: 'data_updated', tournamentId: t.id, data: t, _serverMirror: true });
}

// ─── 选手历史成绩（比赛结束时自动记录，幂等）───

// 赏金猎人动态奖励（与前端 store.js computeBountyPayouts 同函数体，禁止单端私改）：进圈≈n*20%（3~12 名），
// 门票第 i 名 = max(1, ceil(n/8) - i)；不发月票，积分 = 奖励门票 × pointsPer（默认 20，0 = 不发）
function computeBountyPayouts(n, pointsPer) {
  n = Math.max(0, parseInt(n, 10) || 0);
  if (n <= 0) return { places: 0, tickets: [], monthly: [], points: [] };
  let per = 20;
  if (pointsPer !== undefined && pointsPer !== null && pointsPer !== '') {
    per = Math.max(0, parseInt(pointsPer, 10) || 0);
  }
  const places = Math.max(3, Math.min(12, Math.round(n * 0.2)));
  const head = Math.max(1, Math.ceil(n / 8));
  const tickets = [], monthly = [], points = [];
  for (let i = 0; i < places; i++) {
    const tk = Math.max(1, head - i);
    tickets.push(tk);
    monthly.push(0);
    points.push(per > 0 ? Math.max(10, tk * per) : 0);
  }
  return { places, tickets, monthly, points };
}

// 服务器镜像版：报名/退赛后刷新赏金猎人的动态奖励圈（就地更新 t 并广播）
function refreshMirrorDynamicRewards(t) {
  if (!t || t.status === 'finished') return;
  // 赏金猎人快捷动态：仅当未显式使用通用双模式（上方方案未设动态）时采用猎头内置公式；
  // 若管理员在上方把「进圈名次/每名奖励」设为动态，则统一走通用计算（尊重自定义参数）
  const bountyMode = t.type === 'entertainment_bounty' && t.dynamicRewards && !t.placesAuto && !t.rewardAuto;
  const generalMode = !bountyMode && (t.placesAuto || t.rewardAuto);
  if (!bountyMode && !generalMode) return;
  const n = (t.players || []).length;
  const minPlayers = (t.rewardMinPlayers !== undefined && t.rewardMinPlayers !== null && t.rewardMinPlayers !== '')
    ? Math.max(1, parseInt(t.rewardMinPlayers, 10) || 20) : 20;
  // 触发门槛比较值：按「报名人数」或「总票数」计算（与 store 端同一口径）
  const _eT = Math.max(1, parseInt(t.entryTickets, 10) || 1);
  const _rT = Math.max(1, parseInt(t.rebuyTickets, 10) || 1);
  const _aT = Math.max(1, parseInt(t.addonTickets, 10) || 1);
  const _rN = (t.players || []).reduce((s, p) => s + (p.rebuyCount || 0), 0);
  const _aN = (t.players || []).reduce((s, p) => s + (p.addonCount || 0), 0);
  const triggerVal = (t.rewardMinBasis === 'tickets') ? (n * _eT + _rN * _rT + _aN * _aT) : n;
  let r;
  // 触发门槛仅约束「动态门票池」与赏金快捷动态；纯「进圈名次动态（手动奖励）」不受门槛影响
  if (triggerVal < minPlayers && (t.rewardAuto || bountyMode)) {
    // 未达触发门槛：固定奖励（手动表有内容则用，否则默认前三名小奖）
    r = computeFixedRewards(t);
  } else if (bountyMode) {
    r = computeBountyPayouts(n, t.rewardPointsPer);
  } else {
    r = computeAutoPayouts(t);
  }
  if (!r) return;
  t.payoutPlaces = r.places;
  // 手动奖励表（manual:true）：只同步名次，奖励表保持管理员原样，避免动态名次改写/截断
  if (r.manual !== true) {
    t.payoutTickets = r.tickets;
    t.payoutMonthlyTickets = r.monthly;
    t.payoutPoints = r.points;
  }
}

// 通用双模式动态奖励（与前端 store.js computeAutoPayouts 同函数体，禁止单端私改）。
// 报名 ≥ rewardMinPlayers（默认 20）才动态，否则回落固定（优先手动奖励表，无则前三名 3/2/1、积分=门票×rewardPointsPer，不发月票）。
// placesAuto → 进圈 = max(3, min(15, round(n*placesPct/100)))，否则用手填 payoutPlaces（调用方传 manualPlaces）；
// rewardAuto → 门票池 = floor((报名+Rebuy+Addon)×rewardPct/100) 按名次线性递减瓜分，积分 = 奖励门票×rewardPointsPer（默认 20，0 = 不发）。
function fixedFallbackRewards(t) {
  const n = Math.max(0, (t && t.players) ? t.players.length : 0);
  if (n <= 0) return { places: 0, tickets: [], monthly: [], points: [] };
  const rows = Math.min(3, n);
  const per = (t.rewardPointsPer !== undefined && t.rewardPointsPer !== null && t.rewardPointsPer !== '')
    ? Math.max(0, parseInt(t.rewardPointsPer, 10) || 0) : 20;
  const tickets = [], monthly = [], points = [];
  for (let i = 0; i < rows; i++) {
    const tk = Math.max(1, 3 - i);
    tickets.push(tk);
    monthly.push(0);
    points.push(per > 0 ? tk * per : 0);
  }
  return { places: rows, tickets, monthly, points };
}
// 固定回落基准：管理员配置过手动奖励表(manualRewardsSet)则原样使用；
// 否则回落到「前三名小奖」（与 store 端 computeFixedRewards 同一函数体）
function computeFixedRewards(t) {
  if (t && t.manualRewardsSet) {
    const mt = Array.isArray(t.payoutTickets) ? t.payoutTickets : [];
    const mm = Array.isArray(t.payoutMonthlyTickets) ? t.payoutMonthlyTickets : [];
    const mp = Array.isArray(t.payoutPoints) ? t.payoutPoints : [];
    const maxLen = Math.max(mt.length, mm.length, mp.length);
    let places = Math.max(0, parseInt(t.payoutPlaces, 10) || 0);
    if (places <= 0) places = maxLen;
    if (places <= 0) places = 3;
    const rows = Math.min(places, maxLen);
    const tickets = [], monthly = [], points = [];
    for (let i = 0; i < rows; i++) {
      tickets.push(Math.max(0, parseInt(mt[i], 10) || 0));
      monthly.push(Math.max(0, parseInt(mm[i], 10) || 0));
      points.push(Math.max(0, parseInt(mp[i], 10) || 0));
    }
    return { places, tickets, monthly, points, manual: true };
  }
  return fixedFallbackRewards(t);
}
function computeAutoPayouts(t) {
  const players = (t && Array.isArray(t.players)) ? t.players : [];
  const n = players.length;
  const minPlayers = (t.rewardMinPlayers !== undefined && t.rewardMinPlayers !== null && t.rewardMinPlayers !== '')
    ? Math.max(1, parseInt(t.rewardMinPlayers, 10) || 20) : 20;
  // 触发门槛比较值：按「报名人数」(players) 或「总票数」(报名票+Rebuy票+Addon票) 计算
  const entryT = Math.max(1, parseInt(t.entryTickets, 10) || 1);
  const rebuyT = Math.max(1, parseInt(t.rebuyTickets, 10) || 1);
  const addonT = Math.max(1, parseInt(t.addonTickets, 10) || 1);
  const rebuyN = players.reduce((s, p) => s + (p.rebuyCount || 0), 0);
  const addonN = players.reduce((s, p) => s + (p.addonCount || 0), 0);
  const triggerVal = (t.rewardMinBasis === 'tickets') ? (n * entryT + rebuyN * rebuyT + addonN * addonT) : n;
  // 动态奖励池触发门槛：未达 rewardMinPlayers（按所选依据） → 固定奖励回落（仅池模式；
  // 名次动态+手动奖励不受影响，手动表从创建起原样保留）
  if (t.rewardAuto && triggerVal < minPlayers) return computeFixedRewards(t);

  // 固定名次：优先取「动态池固定名次配置」（<20 回落不会覆盖它），否则用手填 payoutPlaces
  let places = (t.rewardPlacesCfg !== undefined && t.rewardPlacesCfg !== null)
    ? Math.max(0, parseInt(t.rewardPlacesCfg, 10) || 0)
    : Math.max(0, parseInt(t.payoutPlaces, 10) || 0);
  if (t.placesAuto) {
    const pct = Math.max(1, Math.min(100, parseInt(t.placesPct, 10) || 15));
    places = Math.max(3, Math.min(15, Math.round(n * pct / 100)));
    if (places > n) places = Math.max(3, n); // 名次不超当前报名
  }
  if (places <= 0) return { places: 0, tickets: [], monthly: [], points: [] };

  const tickets = [], monthly = [], points = [];
  if (!t.rewardAuto) {
    // 手动奖励表：动态名次下保留管理员原表行数（不补零不截断），仅返回需更新的 places 与 manual 标记
    const mt = Array.isArray(t.payoutTickets) ? t.payoutTickets : [];
    const mm = Array.isArray(t.payoutMonthlyTickets) ? t.payoutMonthlyTickets : [];
    const mp = Array.isArray(t.payoutPoints) ? t.payoutPoints : [];
    const rows = Math.min(places, Math.max(mt.length, mm.length, mp.length));
    for (let i = 0; i < rows; i++) {
      tickets.push(Math.max(0, parseInt(mt[i], 10) || 0));
      monthly.push(Math.max(0, parseInt(mm[i], 10) || 0));
      points.push(Math.max(0, parseInt(mp[i], 10) || 0));
    }
    return { places, tickets, monthly, points, manual: true };
  }

  // 动态门票池：池 = (报名票 + Rebuy票 + Addon票) × rewardPct%
  const totalIn = n * entryT + rebuyN * rebuyT + addonN * addonT;
  const pct = Math.max(1, Math.min(100, parseInt(t.rewardPct, 10) || 20));
  const pool = Math.floor(totalIn * pct / 100);
  // 积分折算：每张奖励门票 → rewardPointsPer 积分（0 = 只发门票不发积分）
  const per = (t.rewardPointsPer !== undefined && t.rewardPointsPer !== null && t.rewardPointsPer !== '')
    ? Math.max(0, parseInt(t.rewardPointsPer, 10) || 0)
    : 20;
  // 线性递减权重瓜分：第 i 名（0-based）权重 = places - i；先 floor 各名次，余量追加给冠军。
  // 门票定稿后再折算积分，保证积分与最终门票严格一致。
  const sumW = places * (places + 1) / 2;
  const raw = [];
  let allocated = 0;
  for (let i = 0; i < places; i++) {
    const w = places - i;
    let tk = Math.floor(pool * w / sumW);
    if (tk < 0) tk = 0;
    raw.push(tk);
    allocated += tk;
  }
  raw[0] += Math.max(0, pool - allocated);
  for (let i = 0; i < places; i++) {
    tickets.push(raw[i]);
    monthly.push(0); // 动态奖励不发放月票
    points.push(per > 0 ? Math.max(0, raw[i] * per) : 0);
  }
  return { places, tickets, monthly, points };
}

// 与前端 blinds.js 一致的奖池分配结构
const PAYOUT_STRUCTURES = {
  small: { minPlayers: 0, maxPlayers: 19, percentages: [0.50, 0.30, 0.12, 0.08] },
  medium: { minPlayers: 20, maxPlayers: 49, percentages: [0.35, 0.20, 0.13, 0.09, 0.06, 0.05, 0.04, 0.03, 0.025, 0.025] },
  large: { minPlayers: 50, maxPlayers: 99, percentages: [0.30, 0.18, 0.12, 0.08, 0.06, 0.05, 0.04, 0.03, 0.025, 0.025, 0.02, 0.02, 0.015, 0.015, 0.012, 0.012, 0.01, 0.01] },
  xlarge: { minPlayers: 100, maxPlayers: 99999, percentages: [0.25, 0.15, 0.10, 0.07, 0.05, 0.04, 0.035, 0.03, 0.025, 0.025, 0.02, 0.02, 0.015, 0.015, 0.012, 0.012, 0.01, 0.01, 0.008, 0.008] },
};

function computePrizePool(t) {
  const players = t.players || [];
  const rebuyCount = players.reduce((s, p) => s + (p.rebuyCount || 0), 0);
  const addonCount = players.reduce((s, p) => s + (p.addonCount || 0), 0);
  return (t.buyIn || 0) * players.length + (t.rebuyAmount || 0) * rebuyCount + (t.addonAmount || 0) * addonCount;
}

function computePayouts(prizePool, playerCount) {
  let structure = PAYOUT_STRUCTURES.medium;
  for (const key in PAYOUT_STRUCTURES) {
    const s = PAYOUT_STRUCTURES[key];
    if (playerCount >= s.minPlayers && playerCount <= s.maxPlayers) { structure = s; break; }
  }
  const maxPositions = Math.min(structure.percentages.length, playerCount);
  const weights = structure.percentages.slice(0, maxPositions);
  const weightSum = weights.reduce((sum, w) => sum + w, 0) || 1;
  const payouts = [];
  let distributed = 0;
  for (let i = 0; i < maxPositions; i++) {
    const isLast = i === maxPositions - 1;
    let amount;
    if (isLast) amount = prizePool - distributed;
    else { amount = Math.floor(prizePool * weights[i] / weightSum); distributed += amount; }
    payouts.push({ position: i + 1, amount });
  }
  return payouts;
}

// 比赛结束 → 为参赛的线上用户（u_ 前缀）记录历史成绩、发放奖励门票与积分
function recordTournamentHistory(t, opts) {
  if (!t || t.status !== 'finished' || !Array.isArray(t.players)) return;
  flowOperator = '系统'; // 名次奖励由系统自动发放
  const players = (t.players || []).slice();
  if (!players.length) return;

  const prizePool = computePrizePool(t);
  const payoutMap = {};
  computePayouts(prizePool, players.length).forEach(p => { payoutMap[p.position] = p.amount; });

  // 奖励圈设置（管理员自定义）
  const payoutPlaces = Math.max(0, t.payoutPlaces || 0);
  const payoutTickets = Array.isArray(t.payoutTickets) ? t.payoutTickets : [];
  const payoutMonthlyTickets = Array.isArray(t.payoutMonthlyTickets) ? t.payoutMonthlyTickets : [];
  const payoutPoints = Array.isArray(t.payoutPoints) ? t.payoutPoints : [];

  // 特殊奖品（月赛等）：按名次自由填写的文字奖品，不参与自动发奖，由管理员现场手动发放。
  // 存储：t.specialPrizes = [{ place: 1, prize: '奖杯 + 纪念T恤' }]
  const specialPrizeOf = (position) => {
    const list = Array.isArray(t.specialPrizes) ? t.specialPrizes : [];
    const hit = list.find(x => x && Number(x.place) === Number(position));
    const txt = hit && hit.prize ? String(hit.prize).trim() : '';
    return txt ? txt.slice(0, 120) : '';
  };

  // 统一奖励计算（发奖与历史快照同源）：数字奖励受 payoutPlaces 约束；自定义奖励解耦，名次值>0 即发（与大屏展示一致）
  // 自定义积分列（带 scoreTypeId）不进「自定义奖励」，单独累计到独立榜单，避免与积分榜/自定义奖励混淆
  const computeRewardsForPosition = (position) => {
    const idx = (position || 0) - 1; // 0-based
    const inPayout = payoutPlaces > 0 && position <= payoutPlaces;
    const tickets = inPayout && idx >= 0 && idx < payoutTickets.length ? (parseInt(payoutTickets[idx], 10) || 0) : 0;
    const monthly = inPayout && idx >= 0 && idx < payoutMonthlyTickets.length ? (parseInt(payoutMonthlyTickets[idx], 10) || 0) : 0;
    const points = inPayout && idx >= 0 && idx < payoutPoints.length ? (parseInt(payoutPoints[idx], 10) || 0) : 0;
    const custom = [];
    const scores = {};
    if (idx >= 0 && Array.isArray(t.customRewards)) {
      for (const c of t.customRewards) {
        const vals = Array.isArray(c.values) ? c.values : [];
        const v = idx < vals.length ? (parseInt(vals[idx], 10) || 0) : 0;
        if (v <= 0) continue;
        const sid = normalizeScoreTypeId(c.scoreTypeId);
        if (sid && scoreTypeById(sid, { includeArchived: true })) {
          // 「大师分」只属于大师赛：非大师赛赛事即使误配了该列也不发放（服务端兜底）
          if (sid === MASTER_SCORE_TYPE_ID && String(t.type || '') !== 'master') continue;
          // 已注册的积分类型（含已停用）：计入独立榜单，不出现在「自定义奖励」里
          scores[sid] = (scores[sid] || 0) + v;
          continue;
        }
        custom.push({ name: c.name || '自定义奖励', value: v });
      }
    }
    return { idx, inPayout, tickets, monthly, points, custom, scores };
  };

  // 排名：存活选手按筹码降序在前，淘汰选手按 finishPosition 升序（与前端 getFinalStandings 一致）
  players.sort((a, b) => {
    const aAlive = a.status !== 'eliminated' ? 1 : 0;
    const bAlive = b.status !== 'eliminated' ? 1 : 0;
    if (aAlive !== bAlive) return bAlive - aAlive;
    if (aAlive) return b.stack - a.stack;
    const fa = a.finishPosition || 9999;
    const fb = b.finishPosition || 9999;
    if (fa !== fb) return fa - fb;
    return b.stack - a.stack;
  });

  const standings = players.map((p, i) => {
    const position = p.status === 'eliminated' ? (p.finishPosition || i + 1) : i + 1;
    return { player: p, position, prize: payoutMap[position] || 0 };
  });

  let changed = false;
  for (const s of standings) {
    if (!s.player.memberId) continue; // 仅记录线上注册用户
    const user = userByIdMap().get(s.player.memberId);   // O(1) 索引查用户（原 users.find 为 O(用户数)）
    if (!user) continue;
    if (!user.history) user.history = [];
    if (user.history.some(h => h.tournamentId === t.id)) continue; // 幂等

    // 计算奖励：门票/月票/积分受奖励圈约束；自定义奖励与奖励圈解耦（统一走 computeRewardsForPosition）
    const reward = computeRewardsForPosition(s.position);
    const inPayout = reward.inPayout;
    const ticketsAwarded = reward.tickets;
    const monthlyAwarded = reward.monthly;
    const customEarned = reward.custom;
    // 防刷分：只拦「奖励积分」（内置积分 + 自定义积分 / 独立榜单），门票 / 月票 / 冠军卡照发（避免误伤正常发奖）
    const farm = antiFarmCheck(user, t, players, s.position);
    const pointsAwarded = farm.blocked ? 0 : reward.points;
    const scoresEarned = farm.blocked ? {} : (reward.scores || {});
    const hasScores = Object.keys(scoresEarned).length > 0;
    const cashed = inPayout || s.prize > 0;

    user.history.unshift({
      seasonId: resolveSeasonByDate(t.finishedAt, serverConfig.seasons, serverConfig.defaultSeasonId),
      tournamentId: t.id,
      tournamentName: t.name || '未命名比赛',
      tournamentType: t.type || 'daily',
      // 赛事标签 / 特点：持久化进战绩，选手端历史成绩卡片直接展示（避免赛后改标签导致战绩失真）
      tags: (Array.isArray(t.tags) ? t.tags : []).map(x => String(x).trim()).filter(Boolean).slice(0, 8),
      features: String(t.features || '').trim().slice(0, 40),
      date: t.finishedAt || new Date().toISOString(),
      startedAt: t.startedAt || '',   // 比赛开赛时间（最近战绩展示用）
      finishedAt: t.finishedAt || '', // 比赛结束时间（最近战绩展示用）
      buyIn: t.buyIn || 0,
      position: s.position,
      totalPlayers: players.length,
      prize: s.prize,
      points: pointsAwarded,
      ticketsAwarded,
      monthlyAwarded,
      customRewards: customEarned,
      // 特殊奖品（文字）：只记录、不自动发放，需管理员手动发放；选手端战绩可见
      ...(specialPrizeOf(s.position) ? { specialPrize: specialPrizeOf(s.position), specialPrizeIssued: false } : {}),
      // 自定义积分（大师积分等）：仅用于独立榜单，不写流水、不进资产台账
      ...(hasScores ? { scores: scoresEarned } : {}),
      // 防刷分拦截记录：本场名次奖励积分未计入（参赛/进圈等战绩仍照常统计）
      ...(farm.blocked ? { pointsBlocked: { reasons: farm.reasons, at: new Date().toISOString() } } : {}),
      cashed,
      // 该选手本场的累计重买入 / 附加买入（随结算持久化到账号战绩，排行榜直接读取，不依赖内存/快照）
      rebuyCount: s.player.rebuyCount || 0,
      addonCount: s.player.addonCount || 0,
      // 名次口语化：冠军 / 亚军 / 季军 / 第N名（与 store 结算同表达式，不再用「进圈」标签）
      result: s.position === 1 ? '冠军' : (s.position === 2 ? '亚军' : (s.position === 3 ? '季军' : `第${s.position}名`)),
    });

    // 名次口语化：冠军 / 亚军 / 季军 / 第N名（流水说明清晰可读）
    const posTitle = s.position === 1 ? '冠军' : (s.position === 2 ? '亚军' : (s.position === 3 ? '季军' : `第${s.position}名`));

    // 发放奖励门票（重点：赛事绑定举办门店，奖励门票直接进「赛事举办门店」的用户门店门票，不跨店）
    if (ticketsAwarded > 0) {
      const _rstore = t.storeId || MAIN_STORE_ID;
      addStoreTicket(user, _rstore, ticketsAwarded);
      addUserTransaction(user, {
        type: 'ticket_award',
        amount: 0,
        ticketCount: ticketsAwarded,
        storeId: _rstore,
        assetType: ASSET_TYPE.STORE_TICKET,
        desc: `比赛「${t.name || '未命名'}」${posTitle}奖励 ${ticketsAwarded} 张门店门票（${storeNameById(_rstore)}）`,
        tournamentId: t.id,
      });
    }

    // 发放奖励月票
    if (monthlyAwarded > 0) {
      user.monthlyTickets = (user.monthlyTickets || 0) + monthlyAwarded;
      addUserTransaction(user, {
        type: 'monthly_ticket_award',
        amount: 0,
        ticketCount: monthlyAwarded,
        assetType: ASSET_TYPE.GLOBAL_MONTH_TICKET,
        desc: `比赛「${t.name || '未命名'}」${posTitle}奖励 ${monthlyAwarded} 张月票`,
        tournamentId: t.id,
      });
    }

    // 发放奖励积分（积分是账户资产：奖励积分进入用户流水，账目一目了然）
    if (pointsAwarded > 0) {
      addUserTransaction(user, {
        type: 'points_award',
        amount: 0,
        ticketCount: 0,
        points: pointsAwarded,
        desc: `比赛「${t.name || '未命名'}」${posTitle}奖励 ${pointsAwarded} 积分`,
        tournamentId: t.id,
      });
    }

    if (s.position === 1 && t.type === 'daily') {
      user.championCards = (user.championCards || 0) + 1;
      addUserTransaction(user, {
        type: 'champion_card_award',
        amount: 0,
        ticketCount: 1,
        assetType: ASSET_TYPE.GLOBAL_CHAMPION_CARD,
        desc: `日常赛「${t.name || '未命名'}」冠军奖励 1 张冠军卡`,
        tournamentId: t.id,
      });
    }

    changed = true;
  }
  // 性能：批量补记（启动 / 批量结算）时由调用方统一落盘，避免每场全量写 users.json 的 O(n²) I/O
  if (changed && !(opts && opts.deferSave)) saveUsers();

  // 幂等：已存在同 id 快照则保留首次记录（比赛最终结果）
  if (!tournamentHistory[t.id]) {
    // 规则配置随结算固化（真实开赛时生效的值）：供历史比赛详情展示「完整比赛规则」，
    // 与后台在赛赛事详情（showAdminTournamentDetail）同口径，缺字段的旧快照按「有值才显示」降级
    const rules = {
      // 盲注与时长
      levelDuration: t.levelDuration || 1200,
      levelDurations: (t.levelDurations && typeof t.levelDurations === 'object') ? t.levelDurations : null,
      currentLevel: t.currentLevel || 0,
      blindStructure: Array.isArray(t.blindStructure) ? t.blindStructure : [],
      breakInterval: t.breakInterval || 0, breakDuration: t.breakDuration || 0,
      // Rebuy / Addon 窗口（截止级别与次数上限）
      rebuyEnabled: !!t.rebuyEnabled, rebuyMaxLevels: t.rebuyMaxLevels || 0, rebuyMaxTimes: t.rebuyMaxTimes || 0,
      addonEnabled: !!t.addonEnabled, addonMaxLevels: t.addonMaxLevels || 0, addonMaxTimes: t.addonMaxTimes || 0, addonStack: t.addonStack || 0,
      // 人数 / 报名规则
      maxPlayers: t.maxPlayers || 0, maxTables: t.maxTables || 0,
      signupDeadlineMinutes: t.signupDeadlineMinutes || 0, lateRegLevels: t.lateRegLevels || 0,
      // 支付方式（门票 / 余额 / 均可）
      paymentMode: t.paymentMode || '',
    };
    const snapshot = {
      savedAt: new Date().toISOString(),
      tournament: {
        id: t.id, name: t.name || '未命名比赛',
        type: t.type || 'daily',
        status: t.status, tableSize: t.tableSize || 9,
        startingStack: t.startingStack, blindStructureName: t.blindStructureName || '',
        entryTickets: entryNeedTickets(t), rebuyTickets: t.rebuyTickets || 1, addonTickets: t.addonTickets || 1,
        buyIn: t.buyIn || 0, guarantee: t.guarantee || 0,
        payoutPlaces: t.payoutPlaces || 0, payoutTickets: t.payoutTickets || [], payoutMonthlyTickets: t.payoutMonthlyTickets || [], payoutPoints: t.payoutPoints || [], customRewards: t.customRewards || [], specialPrizes: t.specialPrizes || [],
        startTime: t.startTime || '', createdAt: t.createdAt || '', startedAt: t.startedAt || '', finishedAt: t.finishedAt || '',
        players: players, eliminationOrder: t.eliminationOrder || [],
        ...rules,
        // 赛事标签 / 特点：固化进快照，历史战绩详情 / 后台比赛详情都能展示
        tags: (Array.isArray(t.tags) ? t.tags : []).map(x => String(x).trim()).filter(Boolean).slice(0, 8),
        features: String(t.features || '').trim().slice(0, 40),
      },
      standings: (() => { const _userById = userByIdMap(); return standings.map(s => {
        // 快照与发奖共用同一奖励口径：数字奖励看奖励圈，自定义奖励只看该名次是否配置了值
        const r = computeRewardsForPosition(s.position);
        return {
          position: s.position, name: s.player.name, memberId: s.player.memberId || null,
          memberNo: s.player.memberId ? (_userById.get(s.player.memberId) || {}).memberNo || 0 : 0,
          // 快照固化头像：新查询无需再查账号；旧快照仍由 withStandingAvatars 动态兜底
          avatar: s.player.avatar || '',
          stack: s.player.stack, status: s.player.status,
          rebuyCount: s.player.rebuyCount || 0, addonCount: s.player.addonCount || 0,
          paymentMethod: s.player.paymentMethod || 'manual',
          freeReason: s.player.freeReason || null,
          prize: s.prize,
          cash: (r.inPayout || r.custom.length) ? { tickets: r.tickets, monthly: r.monthly, points: r.points, custom: r.custom } : null,
        };
      }); })(),
      stats: {
        totalPlayers: players.length,
        remainingPlayers: players.filter(p => p.status !== 'eliminated').length,
        rebuyCount: players.reduce((s2, p) => s2 + (p.rebuyCount || 0), 0),
        addonCount: players.reduce((s2, p) => s2 + (p.addonCount || 0), 0),
        tableCount: new Set(players.filter(p => p.status !== 'eliminated').map(p => p.tableNo || 1)).size,
        prizePool: prizePool,
      },
    };
    tournamentHistory[t.id] = snapshot;
    if (opts && opts.deferSave) return true;
    saveJSON(TOURNAMENT_HISTORY_FILE, tournamentHistory);
    return true;
  }
  return (opts && opts.deferSave) ? changed : false;
}

// 查找空位（在所有已有桌的空位中随机抽取；与前端 store.js 逻辑一致）
function findFreeSeat(t) {
  const size = t.tableSize || DEFAULT_TABLE_SIZE;
  const players = (t.players || []).filter(p => p.status !== 'eliminated');
  const occupied = new Set(players.map(p => `${p.tableNo}_${p.seatNo}`));
  let maxTable = 0;
  players.forEach(p => { if ((p.tableNo || 0) > maxTable) maxTable = p.tableNo; });
  // 收集所有现有桌的空位，随机抽取一张
  const emptySeats = [];
  for (let tn = 1; tn <= Math.max(1, maxTable); tn++) {
    for (let sn = 1; sn <= size; sn++) {
      if (!occupied.has(tn + '_' + sn)) emptySeats.push({ tableNo: tn, seatNo: sn });
    }
  }
  if (emptySeats.length > 0) {
    const idx = Math.floor(Math.random() * emptySeats.length);
    return emptySeats[idx];
  }
  // 所有现有桌都满了，开新桌
  return { tableNo: maxTable + 1, seatNo: 1 };
}

// 重新平衡桌位（存活选手随机重排座位）
function rebalanceMirror(t) {
  const size = t.tableSize || DEFAULT_TABLE_SIZE;
  const players = (t.players || []).slice();
  const alive = players.filter(p => p.status !== 'eliminated');
  const eliminated = players.filter(p => p.status === 'eliminated');
  // Fisher-Yates 随机打乱座位顺序
  for (let i = alive.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [alive[i], alive[j]] = [alive[j], alive[i]];
  }
  alive.forEach((p, i) => {
    p.tableNo = Math.floor(i / size) + 1;
    p.seatNo = (i % size) + 1;
  });
  t.players = [...alive, ...eliminated];
}

// ─── 业务逻辑：自助报名 / 退赛 / 重买入 / 附加买入 ───

// 免票白名单：按赛事类型免报名门票；冠军赛/月赛/邀请赛硬门槛不可豁免；Rebuy/Addon 不豁免 =======
function serverDateStr(d) {
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
function whitelistEligibleTypeIds() {
  const ents = (blindLib && blindLib.ENTERTAINMENT_STRUCTURES && typeof blindLib.ENTERTAINMENT_STRUCTURES === 'object')
    ? Object.keys(blindLib.ENTERTAINMENT_STRUCTURES) : [];
  return ['daily', 'weekly', 'master', 'entertainment'].concat(ents.filter(k => k !== 'entertainment'));
}
// 旧白名单没有 types：按「全部可免赛事类型」处理，但依然排除三类硬门槛赛事。
function normalizeWhitelistTypes(types) {
  if (!Array.isArray(types)) return whitelistEligibleTypeIds().filter(t => t !== 'entertainment');
  const eligible = whitelistEligibleTypeIds();
  return Array.from(new Set(types.map(String).filter(t => eligible.indexOf(t) >= 0)));
}
function whitelistTypesMatch(types, t) {
  if (!t || WHITELIST_SPECIAL_TYPES.indexOf(String(t.type || '')) >= 0) return false;
  const list = normalizeWhitelistTypes(types);
  if (!list.length) return false;
  const tt = String(t.type || '');
  return list.some(x => (x === 'entertainment' ? tt.indexOf('entertainment') === 0 : x === tt));
}
function activeWhitelistEntries(memberId) {
  if (!memberId) return [];
  const today = serverDateStr(new Date());
  const list = Array.isArray(serverConfig.whitelist) ? serverConfig.whitelist : [];
  return list.filter(e => {
    if (!e || e.memberId !== memberId) return false;
    if (e.startDate && today < String(e.startDate).slice(0, 10)) return false;
    if (e.endDate && today > String(e.endDate).slice(0, 10)) return false;
    return true;
  });
}
// 返回会员当前生效且适用于该赛事的白名单原因；无 → null。
// 不传 t 时只校验日期（兼容内部调用）；报名必须传 t。
function whitelistReasonFor(memberId, t) {
  for (const e of activeWhitelistEntries(memberId)) {
    if (t && !whitelistTypesMatch(e.types, t)) continue;
    return String(e.name || '').trim() || '白名单';
  }
  return null;
}
// 下发给 web / 小程序：当前生效的免票赛事类型并集（已排除冠军赛/月赛/邀请赛）
function whitelistFreeTypesFor(memberId) {
  const out = new Set();
  activeWhitelistEntries(memberId).forEach(e => normalizeWhitelistTypes(e.types).forEach(t => out.add(t)));
  return Array.from(out);
}

// 邀请赛邀请函（线上用户侧；本地会员侧由浏览器 Store 维护） =======
function genServerInviteCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  for (let i = 0; i < 8; i++) s += chars[Math.floor(Math.random() * chars.length)];
  return 'ZK' + s;
}
function userUnusedInvitation(user, tid) {
  return (Array.isArray(user.invitations) ? user.invitations : []).find(inv => inv && !inv.used && String(inv.tid) === String(tid)) || null;
}

function apiSignup(user, body, me) {
  const t = tournaments.find(x => x.id === body.tournamentId);
  if (!t) return { error: '比赛不存在，请先让管理员启动同步服务器并同步数据' };
  // 统一报名规则校验（已结束 / 人数桌数已满 / 报名截止 / 开赛后迟到注册窗口）
  const check = canSignup(t);
  if (check.error) return { error: check.error };
  if (!t.players) t.players = [];
  const _st = t.storeId || MAIN_STORE_ID; // 报名消耗「赛事举办门店」的门店门票

  if (t.players.some(p => p.memberId === user.id)) {
    return { error: '您已报名本场比赛，请勿重复报名' };
  }

  // 报名门票数：所有赛事都允许 0（0 = 免费报名，不扣门票）；邀请赛/月赛另有各自硬门槛
  const isChampionTournament = t.type === 'champion';
  const isInvitational = t.type === 'invitational';
  const isMonthly = t.type === 'monthly';
  const needTickets = entryNeedTickets(t);
  // 白名单会员按赛事类型免报名门票；冠军赛/月赛/邀请赛不豁免
  const waiver = whitelistReasonFor(user.id, t);
  const myInvite = isInvitational ? userUnusedInvitation(user, t.id) : null;
  if (isInvitational) {
    // 邀请赛：先验证邀请函（必要条件），再按赛事设置扣报名门票
    if (!myInvite) {
      return { error: '本场为邀请赛，仅凭管理员发放的邀请函报名：您还没有本场的未使用邀请函，请联系管理员发放' };
    }
    if (needTickets > 0 && getStoreTicket(user, _st) < needTickets) {
      return { error: `门票不足：本场邀请赛报名需 ${needTickets} 张门店门票（邀请函已就绪），当前 ${storeNameById(_st)} 门店门票 ${getStoreTicket(user, _st)} 张，请先在对应门店用余额兑换门票` };
    }
  } else if (isChampionTournament) {
    if ((user.championCards || 0) < 1) {
      return { error: `冠军卡不足：冠军赛报名需 1 张冠军卡${needTickets > 0 ? ` + ${needTickets} 张门店门票` : '（本场免门票）'}，当前冠军卡 ${user.championCards || 0} 张` };
    }
    if (needTickets > 0 && getStoreTicket(user, _st) < needTickets) {
      return { error: `门票不足：冠军赛报名需 ${needTickets} 张门店门票 + 1 张冠军卡，当前 ${storeNameById(_st)} 门店门票 ${getStoreTicket(user, _st)} 张` };
    }
  } else if (isMonthly) {
    // 月赛：月票为硬门槛（等同冠军赛的冠军卡，白名单不可免），门票按赛事设置可选
    if ((user.monthlyTickets || 0) < 1) {
      return { error: `月票不足：月赛报名需 1 张月票${needTickets > 0 ? ` + ${needTickets} 张门店门票` : ''}，当前月票 ${user.monthlyTickets || 0} 张，可通过赛事奖励获得` };
    }
    if (needTickets > 0 && getStoreTicket(user, _st) < needTickets) {
      return { error: `门票不足：月赛报名需 ${needTickets} 张门店门票（月票已就绪），当前 ${storeNameById(_st)} 门店门票 ${getStoreTicket(user, _st)} 张，请先在对应门店用余额兑换门票` };
    }
  } else if (!waiver && getStoreTicket(user, _st) < needTickets) {
    return { error: `门票不足：报名需 ${needTickets} 张门店门票，当前 ${storeNameById(_st)} 门店门票 ${getStoreTicket(user, _st)} 张，请先兑换或联系管理员` };
  }

  if (isInvitational) {
    // 邀请赛：作废本场邀请函；报名门票按赛事设置扣除（未设置 / 0 则不扣；白名单不豁免）
    user.invitations = (user.invitations || []).map(inv => inv.id === myInvite.id
      ? { ...inv, used: true, usedAt: new Date().toISOString(), usedTid: String(t.id) } : inv);
    addUserTransaction(user, {
      type: 'invitation_use', amount: 0, ticketCount: 0,
      assetType: ASSET_TYPE.GLOBAL_INVITATION, ledgerRows: [{ assetType: ASSET_TYPE.GLOBAL_INVITATION, delta: -1 }],
      desc: `邀请函报名「${t.name || '未知比赛'}」（邀请码 ${myInvite.code}）`, tournamentId: t.id,
    });
    if (needTickets > 0) {
      addStoreTicket(user, _st, -needTickets);
      addUserTransaction(user, {
        type: 'ticket_use', amount: 0, ticketCount: -needTickets, storeId: _st, assetType: ASSET_TYPE.STORE_TICKET,
        desc: `使用 ${needTickets} 张门店门票报名邀请赛「${t.name || '未知比赛'}」（${storeNameById(_st)} · 邀请码 ${myInvite.code}）`, tournamentId: t.id,
      });
    }
  } else if (isChampionTournament) {
    // 冠军赛：消耗 1 张冠军卡 +（按赛事设置的）报名门票（门票可为 0 = 免门票）
    if (needTickets > 0) addStoreTicket(user, _st, -needTickets);
    user.championCards = (user.championCards || 0) - 1;
    addUserTransaction(user, {
      type: 'champion_card_use', amount: 0, ticketCount: 0,
      assetType: ASSET_TYPE.GLOBAL_CHAMPION_CARD, ledgerRows: [{ assetType: ASSET_TYPE.GLOBAL_CHAMPION_CARD, delta: -1 }],
      desc: `冠军赛「${t.name || '未知比赛'}」报名消耗 1 张冠军卡`, tournamentId: t.id,
    });
    if (needTickets > 0) {
      addUserTransaction(user, {
        type: 'ticket_use', amount: 0, ticketCount: -needTickets, storeId: _st, assetType: ASSET_TYPE.STORE_TICKET,
        desc: `使用 ${needTickets} 张门店门票报名冠军赛「${t.name || '未知比赛'}」（${storeNameById(_st)}）`, tournamentId: t.id,
      });
    }
  } else if (isMonthly) {
    // 月赛：消耗 1 张月票（硬门槛）+ 按赛事设置扣门票（可 0；白名单不豁免）
    user.monthlyTickets = (user.monthlyTickets || 0) - 1;
    addUserTransaction(user, {
      type: 'monthly_ticket_use', amount: 0, ticketCount: 0,
      assetType: ASSET_TYPE.GLOBAL_MONTH_TICKET, ledgerRows: [{ assetType: ASSET_TYPE.GLOBAL_MONTH_TICKET, delta: -1 }],
      desc: `月赛「${t.name || '未知比赛'}」报名消耗 1 张月票`, tournamentId: t.id,
    });
    if (needTickets > 0) {
      addStoreTicket(user, _st, -needTickets);
      addUserTransaction(user, {
        type: 'ticket_use', amount: 0, ticketCount: -needTickets, storeId: _st, assetType: ASSET_TYPE.STORE_TICKET,
        desc: `使用 ${needTickets} 张门店门票报名月赛「${t.name || '未知比赛'}」（${storeNameById(_st)}）`, tournamentId: t.id,
      });
    }
  } else if (waiver) {
    // 免门票报名：写明原因（周赛冠军/月赛冠军…），与前端流水口径一致
    addUserTransaction(user, { type: 'signup', amount: 0, ticketCount: 0, desc: `白名单免门票报名「${t.name || '未知比赛'}」（${waiver}）`, tournamentId: t.id });
  } else {
    // 普通赛事：门票可为 0（免费报名，不产生扣票流水）
    if (needTickets > 0) {
      addStoreTicket(user, _st, -needTickets);
      addUserTransaction(user, { type: 'ticket_use', amount: 0, ticketCount: -needTickets, storeId: _st, assetType: ASSET_TYPE.STORE_TICKET, desc: `使用 ${needTickets} 张门店门票报名「${t.name || '未知比赛'}」（${storeNameById(_st)}）`, tournamentId: t.id });
    } else {
      addUserTransaction(user, { type: 'signup', amount: 0, ticketCount: 0, desc: `免费报名「${t.name || '未知比赛'}」（本场免门票）`, tournamentId: t.id });
    }
  }

  // 自动入座（开赛后迟到注册 → status 直接 playing，与前端 store.addPlayer 一致）
  const seat = findFreeSeat(t);
  const player = {
    id: genId('p'),
    name: user.nickname,
    phone: user.phone || '',
    avatar: user.avatar || '',
    tableNo: seat.tableNo,
    seatNo: seat.seatNo,
    stack: t.startingStack,
    status: t.status === 'running' ? 'playing' : 'registered',
    buyInPaid: true,
    memberId: user.id,
    paymentMethod: isChampionTournament ? 'champion_card'
      : isMonthly ? 'monthly_ticket'
      : (isInvitational ? (waiver || needTickets === 0 ? 'invitation' : 'invitation_ticket') : (waiver ? 'whitelist' : 'ticket')),
    // 本次报名实扣的门票数（退赛按此精确返还；邀请赛未设置门票 / 免票白名单时为 0）
    entryTicketsPaid: waiver ? 0 : needTickets,
    inviteCode: isInvitational ? (myInvite ? myInvite.code : null) : undefined,
    freeReason: waiver || null,
    rebuyCount: 0,
    addonCount: 0,
    registeredAt: new Date().toISOString(),
    eliminatedAt: null,
    finishPosition: null,
  };
  t.players.push(player);

  // 赏金猎人赛：报名人数变化 → 动态奖励圈同步刷新（与前端口径一致）
  refreshMirrorDynamicRewards(t);

  saveUsers();
  rebroadcastTournament(t);
  broadcastAccountUpdated();
  return { player, user: adminScopedUser(me, user) };
}

// 退赛规则（与前端 Store.canWithdraw 一致）：已开始/已结束/被淘汰/距开赛不足 30 分钟禁止
function canWithdraw(t, player) {
  if (!player) return { error: '选手不存在' };
  if (player.status === 'eliminated') return { error: '您已被淘汰，无法退赛' };
  if (t.status === 'finished') return { error: '比赛已结束，无法退赛' };
  if (t.status === 'running' || t.status === 'paused') {
    return { error: '比赛已开始，无法退赛（特殊情况请联系管理员处理）' };
  }
  if (t.startTime) {
    const st = new Date(t.startTime).getTime();
    if (!isNaN(st) && Date.now() >= st - 30 * 60 * 1000) {
      return { error: '距开赛不足 30 分钟，无法退赛' };
    }
  }
  return { ok: true };
}

// 报名规则（与前端 Store.canSignup 一致）：已结束/满员/距开赛不足截止分钟禁止；迟到注册窗口内允许
// 报名门票数统一口径：显式 0 = 免费报名；**缺字段（老数据）仍按 1 张**，避免历史赛事被静默改成免费
function entryNeedTickets(t) {
  const raw = t && t.entryTickets;
  if (raw === undefined || raw === null || raw === '') return 1;
  return Math.max(0, parseInt(raw, 10) || 0);
}

function canSignup(t) {
  if (!t) return { error: '比赛不存在' };
  if (t.status === 'finished') return { error: '比赛已结束，无法报名' };

  const players = t.players || [];
  const playerCount = players.length;
  if (t.maxPlayers > 0 && playerCount >= t.maxPlayers) {
    return { error: `本场比赛人数已满（${playerCount}/${t.maxPlayers}），无法报名` };
  }
  if (t.maxTables > 0) {
    const size = t.tableSize || DEFAULT_TABLE_SIZE;
    const maxTable = players.reduce((m, p) => Math.max(m, p.tableNo || 1), 0);
    if (maxTable >= t.maxTables) {
      const occupied = new Set(players.map(p => `${p.tableNo}_${p.seatNo}`));
      let hasFree = false;
      for (let tn = 1; tn <= maxTable && !hasFree; tn++) {
        for (let sn = 1; sn <= size; sn++) {
          if (!occupied.has(tn + '_' + sn)) { hasFree = true; break; }
        }
      }
      if (!hasFree) {
        return { error: `本场比赛桌数已满（${maxTable}/${t.maxTables} 桌），无法报名` };
      }
    }
  }
  if (t.status === 'pending' && t.startTime) {
    const st = new Date(t.startTime).getTime();
    const deadlineMin = t.signupDeadlineMinutes || 0;
    if (!isNaN(st) && deadlineMin > 0 && Date.now() >= st - deadlineMin * 60 * 1000) {
      return { error: `报名已截止（开赛前 ${deadlineMin} 分钟停止报名）` };
    }
  }
  if (t.status === 'running' || t.status === 'paused') {
    const lateReg = t.lateRegLevels || 0;
    if (lateReg > 0 && (t.currentLevel || 0) < lateReg) {
      return { ok: true, late: true };
    }
    return { error: '比赛已开始，无法报名' };
  }
  return { ok: true };
}

// 统一 Rebuy 规则（与前端 Store.canRebuy 一致）
// 专业赛事规则：仅被淘汰选手、比赛进行中、截止级别内、未超次数上限
function canRebuy(t, player) {
  if (!t) return { error: '比赛不存在' };
  if (!t.rebuyEnabled) return { error: '本场比赛未开启重买入（Rebuy）' };
  if (!player) return { error: '选手不存在' };
  if (player.status !== 'eliminated') {
    return { error: '仅被淘汰的选手可 Rebuy（在赛选手不能补充筹码）' };
  }
  if (t.status !== 'running') return { error: '比赛未在进行中，无法 Rebuy' };
  if ((t.currentLevel || 0) >= (t.rebuyMaxLevels || 6)) {
    return { error: `已超过 Rebuy 截止级别（Level ${t.rebuyMaxLevels}），无法重买入` };
  }
  if ((t.rebuyMaxTimes || 0) > 0 && (player.rebuyCount || 0) >= t.rebuyMaxTimes) {
    return { error: `已达 Rebuy 次数上限（${t.rebuyMaxTimes} 次）` };
  }
  return { ok: true };
}

// Addon 规则（与前端 Store.canAddon 一致）：仅开启 Addon、进行中、截止级别内、未超上限；仅限未淘汰选手
function canAddon(t, player) {
  if (!t) return { error: '比赛不存在' };
  if (!t.addonEnabled) return { error: '本场比赛未开启附加买入（Addon）' };
  if (!player) return { error: '选手不存在' };
  if (player.status === 'eliminated') {
    return { error: '已淘汰选手请使用 Rebuy 重新买入' };
  }
  if (t.status !== 'running') return { error: '比赛未在进行中，无法 Addon' };
  if ((t.currentLevel || 0) >= (t.addonMaxLevels || 6)) {
    return { error: `已超过 Addon 截止级别（Level ${t.addonMaxLevels}），无法附加买入` };
  }
  if ((t.addonMaxTimes || 0) > 0 && (player.addonCount || 0) >= t.addonMaxTimes) {
    return { error: `已达 Addon 次数上限（${t.addonMaxTimes} 次）` };
  }
  return { ok: true };
}

function apiWithdraw(user, body, me) {
  const t = tournaments.find(x => x.id === body.tournamentId);
  if (!t) return { error: '比赛不存在' };
  const player = (t.players || []).find(p => p.memberId === user.id);
  if (!player) return { error: '您未报名本场比赛' };

  // 统一退赛规则校验（已开始 / 已结束 / 被淘汰 / 距开赛不足30分钟均禁止退赛）
  const check = canWithdraw(t, player);
  if (check.error) return { error: check.error };
  const _st = t.storeId || MAIN_STORE_ID; // 退赛返还「赛事举办门店」的门店资产

  // 退款：按原支付方式退回门票/邀请函/余额（票制报名退门票；兼容旧余额数据）
  // 实扣门票以报名时记录的 entryTicketsPaid 为准；旧数据（无该字段）按支付方式回退推算
  // 注意：必须区分「字段缺失」与「实扣 0 张」——Number(null) === 0，直接判断会漏返旧数据的门票
  const paidRaw = player.entryTicketsPaid;
  const hasPaidRecord = paidRaw !== null && paidRaw !== undefined && paidRaw !== '' && Number.isFinite(Number(paidRaw));
  const paidTickets = hasPaidRecord
    ? Math.max(0, Number(paidRaw))
    : ((player.paymentMethod === 'ticket' || player.paymentMethod === 'champion_card') ? Math.max(1, t.entryTickets || 1) : 0);
  const refundInvitation = () => {
    user.invitations = (user.invitations || []).map(inv =>
      String(inv.tid) === String(t.id) && inv.used
        ? { ...inv, used: false, usedAt: null, usedTid: null } : inv);
    addUserTransaction(user, { type: 'invitation_refund', amount: 0, ticketCount: 1, assetType: ASSET_TYPE.GLOBAL_INVITATION, desc: `退赛返还邀请函「${t.name}」（可再次报名）`, tournamentId: t.id });
  };
  if (player.paymentMethod === 'invitation' || player.paymentMethod === 'invitation_ticket') {
    // 邀请赛：返还邀请函；若报名时同时扣了门票，一并返还
    refundInvitation();
    if (paidTickets > 0) {
      addStoreTicket(user, _st, paidTickets);
      addUserTransaction(user, { type: 'ticket_refund', amount: 0, ticketCount: paidTickets, storeId: _st, assetType: ASSET_TYPE.STORE_TICKET, desc: `退赛返还门店门票「${t.name}」（${storeNameById(_st)}）`, tournamentId: t.id });
    }
  } else if (player.paymentMethod === 'ticket') {
    if (paidTickets > 0) {
      addStoreTicket(user, _st, paidTickets);
      addUserTransaction(user, { type: 'ticket_refund', amount: 0, ticketCount: paidTickets, storeId: _st, assetType: ASSET_TYPE.STORE_TICKET, desc: `退赛返还门店门票「${t.name}」（${storeNameById(_st)}）`, tournamentId: t.id });
    }
  } else if (player.paymentMethod === 'champion_card') {
    // 冠军赛：报名 = 门票 + 冠军卡 → 退赛全部返还（未开赛前提由 canWithdraw 保证）
    addStoreTicket(user, _st, paidTickets);
    user.championCards = (user.championCards || 0) + 1;
    addUserTransaction(user, { type: 'ticket_refund', amount: 0, ticketCount: paidTickets, storeId: _st, assetType: ASSET_TYPE.STORE_TICKET, desc: `退赛返还门店门票「${t.name}」（${storeNameById(_st)}）`, tournamentId: t.id });
    addUserTransaction(user, { type: 'champion_card_award', amount: 0, ticketCount: 0, assetType: ASSET_TYPE.GLOBAL_CHAMPION_CARD, bizType: BIZ_TYPE.REFUND, ledgerRows: [{ assetType: ASSET_TYPE.GLOBAL_CHAMPION_CARD, delta: 1 }], desc: `退赛返还冠军卡「${t.name}」`, tournamentId: t.id });
  } else if (player.paymentMethod === 'monthly_ticket') {
    // 月赛：报名 = 月票 +（可选的）门票 → 退赛全部返还（未开赛前提由 canWithdraw 保证）
    if (paidTickets > 0) {
      addStoreTicket(user, _st, paidTickets);
      addUserTransaction(user, { type: 'ticket_refund', amount: 0, ticketCount: paidTickets, storeId: _st, assetType: ASSET_TYPE.STORE_TICKET, desc: `退赛返还门店门票「${t.name}」（${storeNameById(_st)}）`, tournamentId: t.id });
    }
    user.monthlyTickets = (user.monthlyTickets || 0) + 1;
    addUserTransaction(user, { type: 'monthly_ticket_refund', amount: 0, ticketCount: 0, assetType: ASSET_TYPE.GLOBAL_MONTH_TICKET, bizType: BIZ_TYPE.REFUND, ledgerRows: [{ assetType: ASSET_TYPE.GLOBAL_MONTH_TICKET, delta: 1 }], desc: `退赛返还月票「${t.name}」`, tournamentId: t.id });
  } else if (player.paymentMethod === 'balance') {
    addStoreBalance(user, _st, t.buyIn);
    addUserTransaction(user, { type: 'refund', amount: t.buyIn, storeId: _st, assetType: ASSET_TYPE.STORE_BALANCE, desc: `退赛退款「${t.name}」（${storeNameById(_st)}）`, tournamentId: t.id });
  }

  t.players = (t.players || []).filter(p => p.memberId !== user.id);
  if (t.status !== 'running') rebalanceMirror(t);

  // 赏金猎人赛：退赛人数变化 → 动态奖励圈同步收缩
  refreshMirrorDynamicRewards(t);

  saveUsers();
  rebroadcastTournament(t);
  broadcastAccountUpdated();
  return { ok: true, user: adminScopedUser(me, user) };
}

function apiRebuy(user, body, me) {
  const t = tournaments.find(x => x.id === body.tournamentId);
  if (!t) return { error: '比赛不存在' };
  const player = (t.players || []).find(p => p.memberId === user.id);
  if (!player) return { error: '您未报名本场比赛' };
  // 统一 Rebuy 规则（仅被淘汰 / 进行中 / 截止级别内 / 次数上限内）
  const check = canRebuy(t, player);
  if (check.error) return { error: check.error };
  // 票制：Rebuy 需 rebuyTickets 张门店门票（消耗「赛事举办门店」的门票）
  const needTickets = Math.max(1, t.rebuyTickets || 1);
  const _st = t.storeId || MAIN_STORE_ID;
  if (getStoreTicket(user, _st) < needTickets) {
    return { error: `门票不足：Rebuy 需 ${needTickets} 张门店门票，当前 ${storeNameById(_st)} 门店门票 ${getStoreTicket(user, _st)} 张，请先兑换或联系管理员` };
  }
  addStoreTicket(user, _st, -needTickets);
  addUserTransaction(user, { type: 'rebuy', amount: 0, ticketCount: -needTickets, storeId: _st, assetType: ASSET_TYPE.STORE_TICKET, desc: `Rebuy「${t.name || '未知比赛'}」（${storeNameById(_st)} · ${needTickets} 张门店门票）`, tournamentId: t.id });

  // 座位重排：Rebuy 回归后若原座位已被占用（他人中途补位），自动分配新空位
  if (t.players.some(p => p.id !== player.id && p.status !== 'eliminated' &&
      p.tableNo === player.tableNo && p.seatNo === player.seatNo)) {
    const free = findFreeSeat(t);
    player.tableNo = free.tableNo;
    player.seatNo = free.seatNo;
  }

  player.stack = t.startingStack;
  player.status = 'playing';
  player.rebuyCount = (player.rebuyCount || 0) + 1;
  player.eliminatedAt = null;
  player.finishPosition = null;
  t.eliminationOrder = (t.eliminationOrder || []).filter(id => id !== player.id);

  refreshMirrorDynamicRewards(t); // rebuy 改变门票池 → 动态奖励同步
  saveUsers();
  rebroadcastTournament(t);
  broadcastAccountUpdated();
  return { ok: true, player, user: adminScopedUser(me, user) };
}

function apiAddon(user, body, me) {
  const t = tournaments.find(x => x.id === body.tournamentId);
  if (!t) return { error: '比赛不存在' };
  const player = (t.players || []).find(p => p.memberId === user.id);
  // 统一 Addon 规则（开启 / 在赛 / 截止级别内 / 次数上限内）
  const check = canAddon(t, player);
  if (check.error) return { error: check.error };
  // 票制：Addon 需 addonTickets 张门店门票（消耗「赛事举办门店」的门票）
  const needTickets = Math.max(1, t.addonTickets || 1);
  const _st = t.storeId || MAIN_STORE_ID;
  if (getStoreTicket(user, _st) < needTickets) {
    return { error: `门票不足：Addon 需 ${needTickets} 张门店门票，当前 ${storeNameById(_st)} 门店门票 ${getStoreTicket(user, _st)} 张，请先兑换或联系管理员` };
  }
  addStoreTicket(user, _st, -needTickets);
  addUserTransaction(user, { type: 'addon', amount: 0, ticketCount: -needTickets, storeId: _st, assetType: ASSET_TYPE.STORE_TICKET, desc: `Addon「${t.name || '未知比赛'}」（${storeNameById(_st)} · ${needTickets} 张门店门票）`, tournamentId: t.id });

  player.stack += (t.addonStack || t.startingStack);
  player.addonCount = (player.addonCount || 0) + 1;

  refreshMirrorDynamicRewards(t); // addon 改变门票池 → 动态奖励同步
  saveUsers();
  rebroadcastTournament(t);
  broadcastAccountUpdated();
  return { ok: true, player, user: adminScopedUser(me, user) };
}

// ─── 管理操作（充值 / 发门票）───

function apiAdminRecharge(body, me) {
  const user = users.find(u => u.id === body.userId);
  if (!user) return { error: '用户不存在' };
  const amount = Math.floor(Number(body.amount));
  if (!amount || amount <= 0) return { error: '请输入有效充值金额' };
  const _store = resolveStoreIdStrict(me, body.storeId); // 店长强制落本店；超管可指定（须为有效门店）
  if (!_store) return { error: '门店不存在或已停用' };
  addStoreBalance(user, _store, amount);
  user.totalRecharge = (user.totalRecharge || 0) + amount;
  addUserTransaction(user, { type: 'recharge', amount, storeId: _store, assetType: ASSET_TYPE.STORE_BALANCE, desc: (body.note ? body.note + ' · ' : '') + '管理员充值' + (storeNameById(_store) ? '（' + storeNameById(_store) + '）' : '') });
  saveUsers();
  broadcastAccountUpdated();
  return { ok: true, user: adminScopedUser(me, user) };
}

function apiAdminIssueTicket(body, me) {
  const user = users.find(u => u.id === body.userId);
  if (!user) return { error: '用户不存在' };
  const count = Math.floor(Number(body.count));
  if (!count || count <= 0) return { error: '请输入有效数量' };
  const kind = (body.kind === 'monthly' || body.kind === 'week' || body.kind === 'champion') ? body.kind : 'ticket';
  const _store = resolveStoreIdStrict(me, body.storeId);
  if (!_store) return { error: '门店不存在或已停用' };
  let assetType = ASSET_TYPE.GLOBAL_MONTH_TICKET;
  let descKind = '管理员发放月票';
  let txType = 'monthly_ticket_issue';
  if (kind === 'ticket') {
    // 门店门票：隔离资产，落到指定门店
    addStoreTicket(user, _store, count);
    assetType = ASSET_TYPE.STORE_TICKET;
    txType = 'ticket_issue';
    descKind = '管理员发放门票' + (storeNameById(_store) ? '（' + storeNameById(_store) + '）' : '');
  } else if (kind === 'monthly') {
    user.monthlyTickets = (user.monthlyTickets || 0) + count; // 月票：全局通用
    assetType = ASSET_TYPE.GLOBAL_MONTH_TICKET;
    txType = 'monthly_ticket_issue';
    descKind = '管理员发放月票';
  } else if (kind === 'week') {
    user.weekTicket = (Number(user.weekTicket) || 0) + count; // 周票：全局通用
    assetType = ASSET_TYPE.GLOBAL_WEEK_TICKET;
    txType = 'week_ticket_issue';
    descKind = '管理员发放周票';
  } else {
    user.championCards = (user.championCards || 0) + count; // 冠军卡：全局通用
    assetType = ASSET_TYPE.GLOBAL_CHAMPION_CARD;
    txType = 'champion_card_award';
    descKind = '管理员发放冠军卡';
  }
  addUserTransaction(user, {
    type: txType,
    amount: 0,
    ticketCount: count,
    storeId: _store,
    assetType,
    desc: body.note || descKind,
  });
  saveUsers();
  broadcastAccountUpdated();
  return { ok: true, user: adminScopedUser(me, user) };
}

// 管理员手动扣减用户门店余额（超管可指定门店；店长强制本店）：不允许扣成负数，超额时扣至 0
function apiAdminDeductBalance(body, me) {
  const user = users.find(u => u.id === body.userId);
  if (!user) return { error: '用户不存在' };
  const amount = Math.floor(Number(body.amount));
  if (!amount || amount <= 0) return { error: '请输入有效扣减金额' };
  const _store = resolveStoreIdStrict(me, body.storeId); // 店长强制落本店；超管可指定（须为有效门店）
  if (!_store) return { error: '门店不存在或已停用' };
  const before = getStoreBalance(user, _store);
  const deduct = Math.min(before, amount);
  if (deduct > 0) addStoreBalance(user, _store, -deduct);
  addUserTransaction(user, {
    type: 'balance_deduct',
    amount: -deduct,
    storeId: _store,
    assetType: ASSET_TYPE.STORE_BALANCE,
    desc: (body.note ? body.note + ' · ' : '') + '管理员扣减余额' + (storeNameById(_store) ? '（' + storeNameById(_store) + '）' : ''),
  });
  saveUsers();
  broadcastAccountUpdated();
  return { ok: true, deducted: deduct, balance: getStoreBalance(user, _store), user: adminScopedUser(me, user) };
}

// 管理员手动扣减用户门票/月票（数量自定义）：不允许扣成负数，超额时扣至 0 并备注
// 同时写入用户流水（用户日志）与操作日志（后台日志）
function apiAdminDeductTicket(body, me) {
  const user = users.find(u => u.id === body.userId);
  if (!user) return { error: '用户不存在' };
  const count = Math.floor(Number(body.count));
  if (!count || count <= 0) return { error: '请输入有效扣减数量' };
  const kind = (body.kind === 'monthly' || body.kind === 'week' || body.kind === 'champion') ? body.kind : 'ticket';
  const _store = resolveStoreIdStrict(me, body.storeId);
  if (!_store) return { error: '门店不存在或已停用' };
  let assetType = ASSET_TYPE.GLOBAL_MONTH_TICKET;
  let label = '月票';
  let txType = 'monthly_ticket_deduct';
  let before = 0, deduct = 0;
  if (kind === 'ticket') {
    before = getStoreTicket(user, _store);
    deduct = Math.min(count, before);
    addStoreTicket(user, _store, -deduct);
    assetType = ASSET_TYPE.STORE_TICKET;
    label = '门店门票';
    txType = 'ticket_deduct';
  } else if (kind === 'monthly') {
    before = user.monthlyTickets || 0;
    deduct = Math.min(count, before);
    user.monthlyTickets = before - deduct;
    assetType = ASSET_TYPE.GLOBAL_MONTH_TICKET;
    label = '月票';
    txType = 'monthly_ticket_deduct';
  } else if (kind === 'week') {
    before = Number(user.weekTicket) || 0;
    deduct = Math.min(count, before);
    user.weekTicket = before - deduct;
    assetType = ASSET_TYPE.GLOBAL_WEEK_TICKET;
    label = '周票';
    txType = 'week_ticket_deduct';
  } else {
    before = user.championCards || 0;
    deduct = Math.min(count, before);
    user.championCards = before - deduct;
    assetType = ASSET_TYPE.GLOBAL_CHAMPION_CARD;
    label = '冠军卡';
    txType = 'champion_card_deduct';
  }
  const overNote = count > before ? '（票面不足，已扣至 0）' : '';
  const desc = (body.note ? body.note + ' · ' : '') + `管理员扣减 ${deduct} 张${label}${overNote}`;
  addUserTransaction(user, {
    type: txType,
    amount: 0,
    ticketCount: -deduct,
    storeId: _store,
    assetType,
    desc,
  });
  saveUsers();
  broadcastAccountUpdated();
  return { ok: true, deducted: deduct, user: adminScopedUser(me, user) };
}

// 选手余额自助兑换门票：扣指定门店 balance = count × ticketPrice，加该门店门票
function apiExchangeTicket(user, body) {
  const n = Math.floor(Number(body.count));
  if (!n || n <= 0) return { error: '请输入有效的兑换数量' };
  const price = serverConfig.ticketPrice > 0 ? serverConfig.ticketPrice : 100;
  const cost = n * price;
  const _store = String(body.storeId || MAIN_STORE_ID); // 兑换归属当前所选门店
  if (!isActiveStore(_store)) return { error: '所选门店不存在或已停用' };
  if (getStoreBalance(user, _store) < cost) {
    return { error: `余额不足：兑换 ${n} 张门票需 ¥${cost}，当前门店余额 ¥${getStoreBalance(user, _store)}，请联系管理员充值` };
  }
  addStoreBalance(user, _store, -cost);
  addStoreTicket(user, _store, n);
  addUserTransaction(user, { type: 'ticket_exchange', amount: -cost, ticketCount: n, storeId: _store, assetType: ASSET_TYPE.STORE_TICKET, desc: `余额兑换 ${n} 张门票（¥${price}/张）` + (storeNameById(_store) ? '（' + storeNameById(_store) + '）' : ''), operator: '用户自助' });
  saveUsers();
  broadcastAccountUpdated();
  return { ok: true, count: n, cost, user: publicUser(user) };
}

// 管理端保存系统配置（门票价格 / 俱乐部名称等），保存后广播 config_updated 让所有端实时生效
function apiAdminSetConfig(body) {
  const next = {};
  if (body.ticketPrice !== undefined) {
    const price = Math.floor(Number(body.ticketPrice));
    if (!price || price <= 0) return { error: '请输入有效的门票价格' };
    next.ticketPrice = price;
  }
  if (body.clubName !== undefined) {
    const name = String(body.clubName || '').trim();
    if (!name) return { error: '俱乐部名称不能为空' };
    next.clubName = name;
  }
  // 存到服务器配置是为了让「另一台设备上的大屏」也能与管理端选择保持一致（localStorage 不跨设备）。
  if (body.soundType !== undefined) {
    const st = String(body.soundType || '').trim();
    if (!['ding', 'bell', 'beep', 'chime', 'dingdong', 'alarm', 'marimba', 'coo', 'siren'].includes(st)) return { error: '提示音类型不正确' };
    next.soundType = st;
  }
  // 自定义 Logo：允许 dataURL 图片（≤300KB）或 ≤20 字符的 emoji/短文本；空串 = 清除（回到默认图标）
  if (body.logo !== undefined) {
    const logo = String(body.logo || '').trim();
    if (!logo) {
      next.logo = '';
    } else if (/^data:image\/(png|jpe?g|gif|webp|svg\+xml);base64,[A-Za-z0-9+/=]+$/.test(logo)) {
      if (logo.length > 300 * 1024) return { error: 'Logo 图片过大，请压缩后再上传（≤300KB）' };
      next.logo = logo;
    } else if (logo.length <= 20 && !logo.includes('"') && !logo.includes('<') && !logo.includes('>')) {
      next.logo = logo;
    } else {
      return { error: 'Logo 格式不正确（图片需为 dataURL，或 ≤20 字符的图标文字）' };
    }
  }
  // 选手风采栏目开关
  if (body.showcaseEnabled !== undefined) {
    showcase.enabled = !!body.showcaseEnabled;
    saveJSON(SHOWCASE_FILE, showcase);
  }
  Object.assign(serverConfig, next);
  saveJSON(CONFIG_FILE, serverConfig);
  // 广播配置变更（选手端/大屏立即刷新）
  broadcast({ type: 'config_updated', config: { ticketPrice: serverConfig.ticketPrice, clubName: serverConfig.clubName || '', soundType: serverConfig.soundType || 'ding', logo: serverConfig.logo || '', showcaseEnabled: !!showcase.enabled } });
  return { ok: true, ticketPrice: serverConfig.ticketPrice, clubName: serverConfig.clubName || '', soundType: serverConfig.soundType || 'ding', logo: serverConfig.logo || '', showcaseEnabled: !!showcase.enabled };
}

// ─── HTTP 服务 ───

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json',
};

// ─── 静态服务安全策略 ───
// 源码运行模式下 server/data 在静态根内，json 直下会泄露 token/密码哈希 →
// ① 扩展名白名单：仅前端页面实际所需类型（.json/.log/.env/.map 一律拒绝）；
// ② 目录黑名单：数据目录、server/、tests/、build/、node_modules/、隐藏目录全部拒绝。
const STATIC_ALLOW_EXT = new Set([
  '.html', '.htm', '.js', '.mjs', '.css',
  '.png', '.jpg', '.jpeg', '.gif', '.svg', '.ico',
  '.woff', '.woff2', '.ttf',
]);
// 禁止访问的目录（含服务器数据目录，即使 DATA_DIR 被指到项目内也会被拦住）
const STATIC_DENY_DIRS = [
  DATA_DIR,
  path.join(ROOT, 'server'),
  path.join(ROOT, 'tests'),
  path.join(ROOT, 'build'),
  path.join(ROOT, 'node_modules'),
];

function isForbiddenStaticPath(filePath) {
  // 隐藏文件/目录（.git / .workbuddy / .env 等）
  const rel = path.relative(ROOT, filePath);
  if (rel.split(/[\\/]/).some(seg => seg.startsWith('.'))) return true;
  // 敏感目录
  for (const dir of STATIC_DENY_DIRS) {
    if (filePath === dir || filePath.startsWith(dir + path.sep)) return true;
  }
  // 扩展名白名单
  if (!STATIC_ALLOW_EXT.has(path.extname(filePath).toLowerCase())) return true;
  return false;
}

// 通用 JSON 响应头（含 gzip 协商：大 JSON 压缩后体积可降 ~90%，显著降低带宽与客户端解析耗时）
const JSON_BASE_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Vary': 'Accept-Encoding',
};
const GZIP_JSON_MIN = 2048;
function acceptGzip(res) {
  try {
    const req = res.req;
    const a = String((req && req.headers && req.headers['accept-encoding']) || '');
    return a.includes('gzip');
  } catch (e) { return false; }
}
function sendJSON(res, code, obj) {
  const plain = JSON.stringify(obj);
  const headers = Object.assign({}, JSON_BASE_HEADERS);
  let body = plain;
  if (plain.length >= GZIP_JSON_MIN && acceptGzip(res)) {
    try { body = zlib.gzipSync(plain, { level: 4 }); headers['Content-Encoding'] = 'gzip'; } catch (e) { body = plain; }
  }
  headers['Content-Length'] = Buffer.byteLength(body);
  res.writeHead(code, headers);
  res.end(body);
}
// 发送「已序列化」的 JSON（可复用已 gzip 的缓冲，避免高并发下重复压缩/序列化）
function sendJSONCached(res, plain, gz) {
  const headers = Object.assign({}, JSON_BASE_HEADERS);
  let body = plain;
  if (gz && acceptGzip(res)) { body = gz; headers['Content-Encoding'] = 'gzip'; }
  headers['Content-Length'] = Buffer.byteLength(body);
  res.writeHead(200, headers);
  res.end(body);
}
// 通用响应短缓存：同一 URL 的高并发请求共享一次序列化与 gzip（2 秒内直接回放，避免重复压缩大 JSON）
// 说明：_respCache 在文件前部声明（saveUsers 在启动迁移期即会清空它，必须早于此处）
const RESP_CACHE_TTL = 5000;   // 5s：兼顾数据新鲜度与高并发下的重复计算成本
function respCacheGet(key) {
  const hit = _respCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > RESP_CACHE_TTL) { _respCache.delete(key); return null; }
  return hit;
}
function respCacheSet(key, plain) {
  try {
    const gz = plain.length >= GZIP_JSON_MIN ? zlib.gzipSync(plain, { level: 4 }) : null;
    const entry = { at: Date.now(), plain, gz };
    _respCache.set(key, entry);
    if (_respCache.size > 40) { // 简单容量上限：删最早的一半
      const keys = Array.from(_respCache.keys()).slice(0, 20);
      keys.forEach(k => _respCache.delete(k));
    }
    return entry;
  } catch (e) { return null; }
}

// 读取 JSON 请求体。maxBytes 默认 1MB；通知素材上传（base64）等场景可传入更大上限。
// 传入 res 时，超限先回 413 JSON 再断开——直接 destroy 会让浏览器报「Failed to fetch」，拿不到明确错误。
function readBody(req, maxBytes, res) {
  const limit = Number(maxBytes) > 0 ? Number(maxBytes) : 1024 * 1024;
  const limitLabel = limit >= 1024 * 1024 ? (Math.round(limit / (1024 * 1024) * 10) / 10 + 'MB') : (Math.round(limit / 1024) + 'KB');
  return new Promise((resolve, reject) => {
    let data = '';
    let tooBig = false;
    let done = false;
    const finish = (fn, v) => { if (done) return; done = true; fn(v); };
    const rejectTooBig = () => {
      const err = new Error('请求体过大（上限 ' + limitLabel + '）');
      err.statusCode = 413;
      // 直接断开会让客户端收到 RST、拿不到 413 响应（浏览器表现为「Failed to fetch」）。
      // 因此先排干客户端仍在上传的数据（只丢弃不累积，不会占内存），等上传结束后再走正常 413 响应。
      const bail = () => finish(reject, err);
      if (res && !res.headersSent) {
        req.resume();
        if (req.readableEnded || req.destroyed) return bail();
        const killer = setTimeout(bail, 60 * 1000); // 兜底：客户端迟迟不结束也强断
        if (killer.unref) killer.unref();
        req.on('end', () => { clearTimeout(killer); bail(); });
        req.on('error', () => { clearTimeout(killer); bail(); });
        req.on('close', () => { clearTimeout(killer); bail(); });
      } else {
        try { req.destroy(); } catch (e) { /* ignore */ }
        bail();
      }
    };
    req.on('data', chunk => {
      if (tooBig) return;
      data += chunk;
      // 超限立即拒答并断开：不能只 destroy 不 reject，否则该请求会一直挂着占资源
      if (data.length > limit) {
        tooBig = true;
        data = '';
        rejectTooBig();
      }
    });
    req.on('end', () => {
      if (tooBig) return;
      if (!data) return finish(resolve, {});
      try { finish(resolve, JSON.parse(data)); }
      catch (e) { finish(reject, new Error('请求体 JSON 解析失败')); }
    });
    req.on('error', e => finish(reject, e));
    req.on('aborted', () => finish(reject, new Error('请求已中断')));
  });
}

// ---------------------------------------------------------------------------
// 静态资源服务：内存缓存 + 构建指纹版本化 + gzip
// ---------------------------------------------------------------------------
// 解决两类长期问题：
//  1) 前端改动后浏览器仍用旧 JS（表现为「功能没生效 / 旧版整页重建像一直在刷新」）——
//     HTML 里所有 js/css 引用自动带上构建指纹 ?v=<build>，指纹变了 URL 就变，浏览器必然取新文件。
//  2) 每个请求都读磁盘 → 并发一高就掉速 —— 文件按 mtime+size 缓存在内存，稳态下零磁盘 IO。
const STATIC_CACHE = new Map();          // filePath -> { mtimeMs, size, buf, gz, gzId }
const STATIC_CACHE_MAX = 6 * 1024 * 1024; // 单文件超过 6MB 不进缓存
const GZIP_MIN = 1024;                    // 小于 1KB 不值得压缩

function listFilesRec(dir, out, depth) {
  if ((depth || 0) > 4) return out;
  let es = [];
  try { es = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return out; }
  for (const e of es) {
    if (e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) listFilesRec(p, out, (depth || 0) + 1);
    else out.push(p);
  }
  return out;
}

// 构建指纹：js/ 与 css/ 下所有文件名 + 体积 + 修改时间 的短哈希（2 秒内复用，避免频繁 stat）
let __buildId = null, __buildIdAt = 0;
function computeBuildId() {
  const now = Date.now();
  if (__buildId && now - __buildIdAt < 2000) return __buildId;
  const h = crypto.createHash('sha1');
  const files = [];
  for (const dir of ['js', 'css']) listFilesRec(path.join(ROOT, dir), files, 0);
  files.sort();
  for (const f of files) {
    try {
      const st = fs.statSync(f);
      h.update(path.relative(ROOT, f).replace(/\\/g, '/') + ':' + st.size + ':' + Math.round(st.mtimeMs));
    } catch (e) { /* 读不到就忽略，不影响服务 */ }
  }
  __buildId = h.digest('hex').slice(0, 10);
  __buildIdAt = now;
  return __buildId;
}

// 读文件（内存缓存）：命中则零磁盘 IO
function readStatic(filePath, cb) {
  fs.stat(filePath, (err, st) => {
    if (err || !st.isFile()) return cb(err || new Error('Not File'));
    const hit = STATIC_CACHE.get(filePath);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return cb(null, hit.buf, hit);
    fs.readFile(filePath, (e2, buf) => {
      if (e2) return cb(e2);
      let entry = null;
      if (st.size <= STATIC_CACHE_MAX) {
        entry = { mtimeMs: st.mtimeMs, size: st.size, buf, gz: null, gzId: null };
        STATIC_CACHE.set(filePath, entry);
        if (STATIC_CACHE.size > 400) { // 简单容量保护：超限清掉最旧的一批
          let n = 0;
          for (const k of STATIC_CACHE.keys()) { STATIC_CACHE.delete(k); if (++n >= 100) break; }
        }
      }
      cb(null, buf, entry);
    });
  });
}

// HTML 注入：API Key + 构建指纹 + <base href="/">（让后台 /admin/ 与选手端 /user/*、/<账号>/* 等
// 嵌套路径下的 js/css/链接都能从站点根解析，无需改写每个资源引用）+ 给 js/css 引用加 ?v= 版本号
function renderHtml(buf) {
  let html = buf.toString('utf8');
  const build = computeBuildId();
  const snippet = '<script>window.__POKER_API_KEY__=' + JSON.stringify(getApiKey())
    + ';window.__POKER_BUILD__=' + JSON.stringify(build) + ';</script>';
  const baseTag = '<base href="/">';
  if (/<head[^>]*>/i.test(html)) {
    html = html.replace(/<head[^>]*>/i, m => m + '\n  ' + snippet + '\n  ' + baseTag);
  } else {
    html = snippet + baseTag + html;
  }
  html = html.replace(/(src|href)="((?:\.\/)?(?:js|css)\/[^"?]+)"/g, (m, attr, p) => attr + '="' + p + '?v=' + build + '"');
  return Buffer.from(html, 'utf8');
}

function serveStatic(req, res, url) {
  let p = url.pathname;
  const ADMIN_P = ADMIN_PATH;
  // 旧入口 / 易猜路径一律 404（基于原始路径判定；后台入口已固定为 /admin，不直接暴露 /index.html）
  if (['/index.html', '/admin.html', '/console', '/console/', '/console.html', '/player'].includes(p) || /^\/console-/.test(p)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('404 Not Found');
  }
  // 管理后台固定入口（登录页 /admin/login）：/admin 规范到带斜杠，保证相对资源路径正确
  if (p === ADMIN_P) { res.writeHead(302, { Location: ADMIN_P + '/' }); return res.end(); }
  if (p === ADMIN_P + '/' || p.indexOf(ADMIN_P + '/') === 0) p = '/index.html';
  // 选手端 SPA：域名根路径 → player.html（由前端按登录态决定落地页）
  if (p === '/' || p === '') p = '/player.html';
  // 显式认证页（登录 / 注册 / 找回 / 扫码登录）
  if (/^\/user\/(login|register|forgot|qrlogin)\/?$/.test(p)) p = '/player.html';
  // 账号域下的各独立页面（赛事 / 展示 / 历史 / 我的 / 排名 / 资料）：统一交给 player.html，前端按段路由
  if (/^\/[^/]+\/(game|shows|showcase|historys|mine|rank|profile)\/?$/.test(p)) p = '/player.html';
  let filePath;
  try {
    filePath = path.resolve(ROOT, '.' + decodeURIComponent(p));
  } catch (e) {
    return sendJSON(res, 400, { error: 'Bad Request' });
  }
  // 防目录穿越
  if (filePath !== ROOT && !filePath.startsWith(ROOT + path.sep)) {
    return sendJSON(res, 403, { error: 'Forbidden' });
  }
  // 防敏感文件泄露（数据目录 / 服务器脚本 / 隐藏文件 / 非白名单类型）
  if (isForbiddenStaticPath(filePath)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('403 Forbidden');
  }
  const ext = path.extname(filePath).toLowerCase();
  readStatic(filePath, (err, buf, entry) => {
    if (err || !buf) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found');
      return;
    }
    const build = computeBuildId();
    let body = buf;
    if (ext === '.html') body = renderHtml(buf);

    const headers = { 'Content-Type': MIME[ext] || 'application/octet-stream' };
    // 版本化 URL（?v= 与当前指纹一致）可长期缓存：浏览器不再每次回源校验 → 抗压能力大幅提升。
    // 指纹一变 URL 就变，浏览器自然取新文件，不会出现「用着旧 JS」的问题。
    const ver = url.searchParams.get('v');
    if (ver && ver === build && /\.(js|css|png|jpg|jpeg|gif|svg|ico|woff2?|ttf)$/.test(ext)) {
      headers['Cache-Control'] = 'public, max-age=31536000, immutable';
    } else if (ext === '.html' || ext === '.js' || ext === '.css') {
      headers['Cache-Control'] = 'no-cache';
    }
    headers['ETag'] = '"' + build + '-' + (entry ? entry.size : buf.length) + '"';
    // 前端自检用：页面比对 window.__POKER_BUILD__ 与本头，不一致就提示「有新版本」（不自动刷新）
    headers['X-Poker-Build'] = build;

    // 文本资源启用 gzip（大文件收益明显，前端 JS 体积可降约 70%）
    const accept = String(req.headers['accept-encoding'] || '');
    const isText = /^(text\/|application\/(javascript|json)|image\/svg)/.test(headers['Content-Type']);
    if (accept.includes('gzip') && isText && body.length >= GZIP_MIN) {
      if (entry) {
        if (!entry.gz || entry.gzId !== build) {
          entry.gz = zlib.gzipSync(body, { level: 6 });
          entry.gzId = build;
        }
        headers['Content-Encoding'] = 'gzip';
        headers['Vary'] = 'Accept-Encoding';
        body = entry.gz;
      } else {
        headers['Content-Encoding'] = 'gzip';
        headers['Vary'] = 'Accept-Encoding';
        body = zlib.gzipSync(body, { level: 6 });
      }
    }
    headers['Content-Length'] = body.length;
    res.writeHead(200, headers);
    if (req.method === 'HEAD') return res.end();
    res.end(body);
  });
}

// ===========================================================================
// 法律文本（用户服务协议 + 隐私政策）
// 唯一正文来源：web 选手端经 GET /api/legal 读取；小程序 utils/agreement.js 保留离线副本，
// 由 tests/verify-legal-docs.js 守卫「两处章节标题一致」，避免口径漂移。
// ===========================================================================
const LEGAL_DOCS = {
  updatedAt: '2026-09-20',
  agreement: {
    key: 'agreement',
    title: '用户服务协议',
    updatedAt: '2026-09-20',
    sections: [
      {
        t: '协议的接受与变更',
        ps: [
          '本协议是您与本俱乐部之间就使用「选手中心」（含网页端与微信小程序，以下简称"本服务"）所订立的约定。请您在注册或使用本服务前完整阅读并理解全部条款，尤其是涉及虚拟资产、责任限制与免责的条款。',
          '您勾选同意、注册账号、登录或实际使用本服务，即视为您已阅读、理解并同意本协议。若您不同意其中任何内容，请立即停止注册或使用。',
          '本俱乐部有权根据业务与规则调整本协议内容，更新后将在本服务内公布并标注生效日期。更新后您继续使用本服务，即视为接受更新后的协议。',
        ],
      },
      {
        t: '账号注册与安全',
        ps: [
          '注册需提供昵称、有效手机号、有效邮箱，并设置不少于 6 位的登录密码；账号名（用户名）为 3-20 位字母、数字或符号，全局唯一。注册时账号名可留空，系统将自动生成一个默认账号名，您可在登录后自行修改一次。',
          '手机号与邮箱用于登录、找回密码、验证码校验与重要通知，二者均须真实有效；请至少保持其中一项可用，以便在需要时完成身份验证。',
          '每位选手原则上仅可使用一个账号，不得出租、出借、转让或与他人共用账号，不得使用他人身份信息注册。',
          '请您妥善保管账号与密码，并对该账号下发生的全部操作负责。若发现账号被他人使用或存在安全风险，请立即修改密码并联系俱乐部管理员。',
          '您应保证所填写信息真实、准确、有效。因信息不实或未及时更新导致的后果，由您自行承担。',
        ],
      },
      {
        t: '个人信息与隐私保护',
        ps: [
          '为提供比赛报名、成绩记录、验证码登录与通知服务，本服务会收集并使用您的昵称、手机号、邮箱、头像，以及参赛、成绩与资产流水等与赛事相关的数据。',
          '您的昵称、头像、会员编号、段位与比赛成绩会在俱乐部大屏、选手端及管理后台中展示，用于赛场叫号、排名与战绩公示。您的手机号、邮箱、账号名、余额等敏感信息不会向其他选手公开。',
          '本服务运行于俱乐部自有服务器，相关数据仅保存在俱乐部本地数据文件中，用于俱乐部内部运营管理，不用于与本服务无关的用途，也不向无关第三方出售或提供。',
          '您可以随时在「我的」页面修改昵称、头像、账号名（一次）与邮箱通知设置。如需更正、删除个人信息或注销账号，请联系俱乐部管理员处理。',
          '关于个人信息的收集范围、使用方式与您的权利，详见同时展示的《隐私政策》，二者共同构成您与本俱乐部之间关于个人信息处理的完整约定。',
        ],
      },
      {
        t: '俱乐部虚拟资产说明',
        ps: [
          '账户余额、门票、月票、冠军卡、积分与邀请函均为本俱乐部内部的记名记账权益，仅可在本服务内按俱乐部规则使用，不是法定货币，不具备现金价值，不可提现、不可转让、不可兑换现金或等价物。',
          '余额可用于兑换门票；门票也可由赛事奖励或管理员发放；月票由赛事奖励获得，用于月赛报名；冠军卡由日赛冠军获得，用于冠军赛报名；邀请函仅用于邀请赛报名，由管理员手动发放并在报名时核销，开赛前退赛可按规则返还。',
          '积分由进圈名次获得，只增不减，用于评定段位与排名展示；段位不构成任何财产权益。',
          '由管理员通过后台发放、扣减或调整的资产变动，均以服务端记录的操作流水为准。若您对资产记录有异议，请携带有效凭证在流水发生之日起 30 日内联系管理员核对。',
        ],
      },
      {
        t: '赛事报名与参赛规则',
        ps: [
          '比赛的类型、盲注结构、起始记分牌、奖励方案与报名限制由俱乐部在创建赛事时确定并公布，您报名即视为接受该场赛事的全部设置。',
          '报名需满足赛事要求（如门票、月票、邀请函等），满员或超过截止时间后将无法报名；比赛开始前 30 分钟内、比赛已开始或已结束后不可退赛。',
          '在满足赛事设置条件时，您可按规定次数与级别限制申请 Rebuy / Addon；具体可用次数、可操作级别以赛事设置与页面提示为准，一经确认不予撤销。',
          '比赛过程中的记分牌、名次、淘汰与剩余人数等以俱乐部现场裁判与系统记录为准。奖励按赛事公布的名次以门票、月票、积分或自定义奖励形式发放。',
        ],
      },
      {
        t: '选手行为规范',
        ps: [
          '本服务为俱乐部组织的智力竞技娱乐活动，严禁任何形式的现金投注、赌资往来、抽头与变相赌博行为，严禁利用本服务从事违法活动。一经发现，俱乐部将立即封停账号并视情况移交相关部门处理。',
          '禁止下列行为：使用多个账号参赛、串通作弊、代打、使用辅助工具或软件、故意拖延比赛、辱骂或骚扰他人、扰乱赛场秩序、伪造比赛数据。',
          '请文明用语、尊重对手与工作人员。赛事现场秩序、着装与桌位安排须服从俱乐部工作人员指引。',
          '未成年人不得注册或使用本服务；俱乐部有权要求用户提供年龄证明，对不符合要求的账号予以停用。',
        ],
      },
      {
        t: '服务的中断、变更与终止',
        ps: [
          '因系统维护、版本升级、服务器或网络故障、不可抗力等原因，本服务可能临时中断或部分功能不可用，俱乐部将尽力尽快恢复。',
          '俱乐部有权根据运营需要新增、调整或下线部分功能与赛事规则，并通过站内公告或管理员通知的方式告知。',
          '若您严重违反本协议或俱乐部规则，俱乐部有权在不另行通知的情况下限制功能、封停账号或终止提供服务，并保留追究相应责任的权利。',
        ],
      },
      {
        t: '免责声明',
        ps: [
          '您使用本服务须自行准备合规的移动设备与网络环境，因设备故障、网络中断、系统时间不同步等非俱乐部原因造成的报名失败、操作中断或数据展示延迟，俱乐部不承担赔偿责任。',
          '因不可抗力或第三方服务（如邮件服务商、短信服务商、微信平台）原因导致验证码延迟或通知未送达的，俱乐部不视为违约，但会协助排查。',
          '在法律允许的范围内，俱乐部对本服务不作任何超出本协议约定范围的明示或默示担保；因您违反本协议或操作不当造成的自身损失，由您自行承担。',
        ],
      },
      {
        t: '法律适用与争议解决',
        ps: [
          '本协议的订立、效力、解释与争议解决均适用中华人民共和国法律。',
          '因本协议或本服务产生的争议，双方应友好协商解决；协商不成的，可向俱乐部所在地有管辖权的人民法院提起诉讼。',
        ],
      },
      {
        t: '联系我们',
        ps: [
          '如您对本协议或个人信息处理有任何疑问、意见或申诉，可通过俱乐部现场工作人员或本服务内公布的联系方式与管理员联系。',
          '感谢您对本俱乐部赛事的支持，祝您参赛愉快。',
        ],
      },
    ],
  },
  privacy: {
    key: 'privacy',
    title: '隐私政策',
    updatedAt: '2026-09-20',
    sections: [
      {
        t: '引言与适用范围',
        ps: [
          '本隐私政策说明本俱乐部在您使用「选手中心」（网页端与微信小程序）过程中，如何收集、使用、存储、共享与保护您的个人信息，以及您对个人信息享有的权利。',
          '本政策是《用户服务协议》的组成部分。请在注册或使用本服务前仔细阅读；您勾选同意《用户服务协议》与《隐私政策》并完成注册，即表示您已理解并同意本政策。',
          '本政策仅适用于本服务，不适用于第三方通过本服务链接提供的服务；第三方服务适用其自身的隐私政策。',
        ],
      },
      {
        t: '我们收集哪些信息',
        ps: [
          '账号与身份信息：昵称、账号名（用户名）、会员编号、头像、加密后的登录密码。登录密码仅以不可逆摘要形式保存，我们无法还原您的明文密码。',
          '联系方式：手机号、邮箱。用于注册校验、验证码登录、找回密码、资产变动与赛事通知；邮箱是否验证、手机号是否已验证的状态亦会被记录。',
          '赛事与资产信息：报名、Rebuy / Addon、退赛、名次、积分、段位、门票、月票、冠军卡、邀请函、账户余额及相应操作流水。',
          '设备与日志信息：登录时间、操作时间、来源 IP 与操作日志，用于安全审计、异常排查与责任认定。',
        ],
      },
      {
        t: '我们如何使用这些信息',
        ps: [
          '提供核心服务：完成注册与登录、赛事报名与结算、资产发放与扣减、排名与战绩展示、验证码校验与重要通知。',
          '保障账号与系统安全：识别异常登录与异常操作，防止账号被盗用、被滥用或用于非本人身份的操作。',
          '运营与改进：统计参赛人数、活跃度等汇总数据以优化赛事安排与服务体验；汇总统计不针对单个个人进行展示。',
          '我们不会将您的个人信息用于自动化决策以外的商业推销；如后续开通营销类通知，将另行取得您的同意，并提供退订方式。',
        ],
      },
      {
        t: '信息的存储与保护',
        ps: [
          '本服务运行于俱乐部自有服务器，您的数据保存在俱乐部本地数据文件中，不会上传至与本服务无关的第三方平台。',
          '我们采取访问控制、操作日志、密码摘要存储、验证码限频与一次性票据等必要措施保护信息安全，并限制内部人员对个人信息的访问范围。',
          '请您妥善保管账号与密码。若发现账号异常，请立即修改密码并联系管理员；因您自身保管不当导致的损失，需由您自行承担。',
          '我们将在实现上述目的所必需的期限内保留您的个人信息；法律法规另有规定或为处理争议所必需的，我们将按相应期限保留。',
        ],
      },
      {
        t: '信息的共享与对外提供',
        ps: [
          '我们不会向无关第三方出售、出租或提供您的个人信息。',
          '为完成短信验证码或邮件通知，我们可能将接收方手机号、邮箱及发送内容提供给您所配置/使用的短信服务商或邮件服务商，仅限用于送达该条验证码或通知。',
          '在下列情形下我们可能依法提供必要信息：获得您的明确同意；依据法律法规或司法、行政机关的强制性要求；为维护俱乐部、其他用户或公众的合法权益所必需。',
        ],
      },
      {
        t: '您的权利',
        ps: [
          '查阅与更正：您可在「我的」页面查看并修改昵称、头像、账号名（仅一次）与邮箱通知设置；手机号、邮箱的更换需按两步验证流程完成。',
          '删除与注销：如需删除个人信息或注销账号，请联系俱乐部管理员；在结清资产与赛事事项后，我们将删除或匿名化您的个人信息，法律法规另有规定的除外。',
          '撤回同意：您可停止使用本服务以撤回授权；停止使用后，与账号相关的功能将不可用，但不影响此前基于您的同意已进行的处理。',
          '投诉与申诉：如您认为个人信息权益受到侵害，可通过俱乐部现场工作人员或本服务内公布的联系方式与管理员联系，我们将在核实后及时处理。',
        ],
      },
      {
        t: '未成年人保护',
        ps: [
          '本服务仅面向年满 18 周岁的成年人。未成年人不得注册或使用本服务。',
          '若发现未成年人使用本服务，我们将停用相关账号并视情况删除其个人信息；如您是未成年人的监护人，请与我们联系。',
        ],
      },
      {
        t: '政策更新与联系我们',
        ps: [
          '我们可能根据业务与法律法规变化更新本政策，更新后将在本服务内公布并标注生效日期；重大变更将以显著方式提示。',
          '如您对本政策或个人信息处理有任何疑问、意见或申诉，可通过俱乐部现场工作人员或本服务内公布的联系方式与管理员联系。',
        ],
      },
    ],
  },
};
async function handleAPI(req, res, url) {
  return reqCtx.run({ req }, async () => {
  currentReq = req; // 供操作日志捕获客户端 IP / UA / 访问方式
  const method = req.method;
  const pathname = url.pathname;

  // 支持跨域预检
  if (method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-API-Key',
    });
    res.end();
    return true;
  }

  // API Key 管理（公网部署鉴权）-----------------------------------------
  // 读取当前 key（仅管理员）；返回的值用于配置小程序 / 网页端
  if (method === 'GET' && pathname === '/api/admin/api-key') {
    const me = requireAdmin(req);
    if (!me) return sendJSON(res, 401, { error: '未授权：请先登录管理后台' });
    if (!me.isSuperAdmin) return sendJSON(res, 403, { error: '仅超级管理员可查看 API 密钥' });
    const g = gateSuperTicket(req, me, null);
    if (!g.ok) return sendJSON(res, 403, { ok: false, needSuperAuth: true, error: g.error });
    const k = getApiKey();
    return sendJSON(res, 200, { ok: true, apiKey: k, masked: maskApiKey(k), hint: '密钥已通过身份验证展示，请立即复制保存；再次查看需重新验证超管身份' });
  }
  // 设置 / 轮换 key（仅超管 + 二次身份验证）。body.apiKey 留空则自动生成高强度随机 key。
  // 明文仅在此刻一次性返回；落盘为密文（apiKeyEnc），杜绝配置泄漏即失守。
  if (method === 'POST' && pathname === '/api/admin/api-key') {
    const me = requireAdmin(req);
    if (!me) return sendJSON(res, 401, { error: '未授权：请先登录管理后台' });
    if (!me.isSuperAdmin) return sendJSON(res, 403, { error: '仅超级管理员可管理 API 密钥' });
    const body = await readBody(req, undefined, res);
    const g = gateSuperTicket(req, me, body);
    if (!g.ok) return sendJSON(res, 403, { ok: false, needSuperAuth: true, error: g.error });
    let key = String(body.apiKey || '').trim();
    if (!key) key = crypto.randomBytes(24).toString('hex');
    serverConfig.apiKeyEnc = encryptApiKey(key);
    delete serverConfig.apiKey; // 明文不再落盘
    saveJSON(CONFIG_FILE, serverConfig);
    logOperation(me, 'update_api_key', {
      context: `更新 API 密钥（${body.apiKey ? '手动设置' : '自动生成'}，指纹 ${key.slice(0, 6)}…${key.slice(-4)}）`,
      meta: { manual: !!body.apiKey, length: key.length },
    });
    console.log('[*] API Key 已更新（来源：管理后台，操作人：' + (me.username || me.phone || me.id) + '）');
    return sendJSON(res, 200, { ok: true, apiKey: key, hint: '密钥已生成，请立即复制保存；再次查看或轮换均需重新验证超管身份' });
  }

  // 赛季管理（分赛季积分排名）-----------------------------------------
  // 读取赛季列表 + 默认赛季（仅管理员）
  // ─── 自定义积分类型（大师积分等）管理 ───
  // 列表：含已停用（管理端需要能看到并恢复）
  if (method === 'GET' && pathname === '/api/admin/score-types') {
    const me = requireAdmin(req);
    if (!me) return sendJSON(res, 401, { error: '未授权：请先登录管理后台' });
    // merged: 该类型与「大师赛榜」重名 → 已并入固定榜、不再单独成榜（管理端可提示）
    return sendJSON(res, 200, {
      ok: true,
      scoreTypes: scoreTypesList({ includeArchived: true }).map(t => Object.assign({}, t, { mergedIntoMaster: isMasterLikeScoreName(t.name) })),
    });
  }
  // 新增 / 更新单个类型：{ id?, name, icon?, color?, archived? }；无 id 则新建（自动生成 s_xxx）
  if (method === 'POST' && pathname === '/api/admin/score-types') {
    const me = requireAdmin(req);
    if (!me) return sendJSON(res, 401, { error: '未授权：请先登录管理后台' });
    const body = await readBody(req, undefined, res);
    const wantId = normalizeScoreTypeId(body.id);
    // 系统内置「大师分」不允许改名 / 停用 / 改色：它只喂大师赛榜，且只在大师赛奖励圈出现
    if (wantId && wantId === MASTER_SCORE_TYPE_ID) {
      return sendJSON(res, 400, { error: '「大师分」是系统内置类型（仅大师赛赛事可用），不能修改' });
    }
    // 删除自定义积分类型（独立榜单）：{ id, remove:true, force? }
    if (wantId && (body.remove === true || body.delete === true)) {
      const l0 = Array.isArray(serverConfig.scoreTypes) ? serverConfig.scoreTypes : [];
      const i0 = l0.findIndex(t => t && t.id === wantId);
      if (i0 < 0) return sendJSON(res, 404, { error: '该积分类型不存在（可能已被删除）' });
      const usedCount = (users || []).reduce((n, u) => n + (u.history || []).filter(h => h && h.scores && h.scores[wantId] != null).length, 0);
      if (usedCount > 0 && body.force !== true) {
        return sendJSON(res, 409, { error: `该类型仍有 ${usedCount} 条历史战绩记录。删除后这些分数不再出现在任何榜单（战绩本身保留）。如确认删除，请再次确认。`, needForce: true, usedCount });
      }
      const removed = l0[i0];
      l0.splice(i0, 1);
      // 同步清理该榜单的赛季 / 说明配置，避免留下孤儿键
      try { if (serverConfig.boardSeasons) delete serverConfig.boardSeasons[wantId]; } catch (e) { /* ignore */ }
      try { if (serverConfig.boardGuides) delete serverConfig.boardGuides[wantId]; } catch (e) { /* ignore */ }
      saveJSON(CONFIG_FILE, serverConfig);
      logOperation(me, 'score_type_delete', { context: `删除自定义积分类型「${removed.name || wantId}」（历史记录 ${usedCount} 条保留但不再计入榜单）` });
      return sendJSON(res, 200, { ok: true, removed: wantId, usedCount });
    }
    let id = wantId;
    if (!id) {
      // 生成稳定 id：s_ + 时间戳后 6 位 + 随机 4 位（不随名称变动，改名不影响已有战绩归属）
      id = 's_' + String(Date.now()).slice(-6) + Math.random().toString(36).slice(2, 6);
    }
    // 新建 / 改名才需要名称（删除走上面的 remove 分支，不需要 name）
    const name = String(body.name || '').trim().slice(0, 20);
    if (!name) return sendJSON(res, 400, { error: '请填写积分类型名称（如「大师积分」）' });
    const list = Array.isArray(serverConfig.scoreTypes) ? serverConfig.scoreTypes : [];
    const idx = list.findIndex(t => t && t.id === id);
    if (idx < 0) {
      // 新建：同名去重（避免出现两个「大师积分」榜单）
      if (scoreTypesList({ includeArchived: true }).some(t => t.name === name)) {
        return sendJSON(res, 400, { error: `已存在同名的积分类型「${name}」，请直接使用或换个名字` });
      }
      list.push({
        id, name,
        icon: String(body.icon || '⭐').slice(0, 4),
        color: /^#[0-9a-fA-F]{3,8}$/.test(String(body.color || '')) ? body.color : '#b07cff',
        archived: !!body.archived,
        // 「我的」页是否展示该独立榜单卡片（排名页恒展示；默认展示）
        showInMine: body.showInMine === undefined ? true : !!body.showInMine,
        createdAt: new Date().toISOString(),
      });
    } else {
      if (scoreTypesList({ includeArchived: true }).some(t => t.id !== id && t.name === name)) {
        return sendJSON(res, 400, { error: `已存在同名的积分类型「${name}」` });
      }
      const t = list[idx];
      t.name = name;
      if (body.icon !== undefined) t.icon = String(body.icon || '⭐').slice(0, 4);
      if (body.color !== undefined && /^#[0-9a-fA-F]{3,8}$/.test(String(body.color || ''))) t.color = body.color;
      if (body.archived !== undefined) t.archived = !!body.archived;
      if (body.showInMine !== undefined) t.showInMine = !!body.showInMine;
    }
    serverConfig.scoreTypes = list;
    saveJSON(CONFIG_FILE, serverConfig);
    broadcast({ type: 'score_types_updated' });
    broadcastAccountUpdated();
    const saved = scoreTypesList({ includeArchived: true }).find(t => t.id === id);
    logOperation(me, 'update_score_types', {
      context: `${idx < 0 ? '新增' : '更新'}自定义积分类型「${name}」${saved && saved.archived ? '（已停用）' : ''}`,
      meta: { id, name, archived: !!(saved && saved.archived) },
    });
    return sendJSON(res, 200, { ok: true, scoreType: saved, scoreTypes: scoreTypesList({ includeArchived: true }) });
  }

  // 服务端口（后台「系统设置 → 服务端口」）：默认 80；改后需重启生效。
  // HTTPS 为可选：配置证书 / 私钥路径并开启后才监听（默认 443）。
  if (method === 'GET' && pathname === '/api/admin/server-port') {
    const me = requireAdmin(req);
    if (!me) return sendJSON(res, 401, { error: '未授权：请先登录管理后台' });
    return sendJSON(res, 200, {
      ok: true,
      httpPort: parseInt(serverConfig.httpPort, 10) || 80,
      https: Object.assign({ enabled: false, port: 443, certPath: '', keyPath: '' }, serverConfig.https || {}),
      restartRequired: true,
      envPort: process.env.PORT || '', // 部署脚本显式指定端口时，配置端口不生效
    });
  }
  if (method === 'POST' && pathname === '/api/admin/server-port') {
    const me = requireAdmin(req);
    if (!me) return sendJSON(res, 401, { error: '未授权：请先登录管理后台' });
    const body = await readBody(req, undefined, res);
    const num = (v, def) => { const n = parseInt(v, 10); return Number.isFinite(n) && n >= 1 && n <= 65535 ? n : def; };
    const prevHttp = parseInt(serverConfig.httpPort, 10) || 80;
    const httpPort = num(body.httpPort, prevHttp);
    const src = body.https || {};
    const prevHttps = serverConfig.https || {};
    const nextHttps = {
      enabled: !!src.enabled,
      port: num(src.port, parseInt(prevHttps.port, 10) || 443),
      certPath: String(src.certPath || '').trim(),
      keyPath: String(src.keyPath || '').trim(),
    };
    if (nextHttps.enabled && (!nextHttps.certPath || !nextHttps.keyPath)) {
      return sendJSON(res, 400, { error: '启用 HTTPS 需同时填写证书与私钥文件路径' });
    }
    serverConfig.httpPort = httpPort;
    serverConfig.https = nextHttps;
    saveJSON(CONFIG_FILE, serverConfig);
    broadcast({ type: 'server_port_updated' });
    logOperation(me, 'update_server_port', {
      context: `服务端口调整为 ${httpPort}${nextHttps.enabled ? `，HTTPS ${nextHttps.port}` : '（HTTPS 关闭）'}（重启后生效）`,
      meta: { httpPort, https: nextHttps },
    });
    return sendJSON(res, 200, { ok: true, httpPort, https: nextHttps, restartRequired: true });
  }

  // 一键重启端口服务：只重启 HTTP / HTTPS 监听（按最新端口配置），数据与其他服务完全不动。
  // WS 会短暂断开，客户端已有自动重连逻辑。仅超级管理员可操作。
  // 内部优雅停机（仅供本机托盘调用）：携带 runtime.json 里的 stopToken。
  // 托盘「停止服务器 / 退出」改走这里 → 先全量落盘再退出；
  // 旧实现用 Stop-Process -Force 直接 TerminateProcess，进程没有任何落盘机会（数据丢失的隐患）。
  if (method === 'POST' && pathname === '/api/internal/stop') {
    const tok = String(req.headers['x-stop-token'] || '');
    const expect = String(process.env.POKER_STOP_TOKEN || '');
    if (!expect || !tok || tok !== expect) return sendJSON(res, 403, { error: '停止令牌无效' });
    sendJSON(res, 200, { ok: true, stopping: true });
    setTimeout(() => {
      try { flushAllData(); } catch (e) { /* ignore */ }
      try { console.log('[i] 收到本机优雅停机指令，数据已落盘，服务退出'); } catch (e) { /* ignore */ }
      process.exit(0);
    }, 150);
    return;
  }

  if (method === 'POST' && pathname === '/api/admin/restart-listener') {
    const me = requireAdmin(req);
    if (!me) return sendJSON(res, 401, { error: '未授权：请先登录管理后台' });
    // canSuper 内联（requireSuper 是局部函数，不在本作用域）
    const canSuper = !!(me && (me.isSuperAdmin || me.role === 'superadmin' || me.role === 'owner'));
    if (!canSuper) return sendJSON(res, 403, { error: '仅超级管理员可重启端口服务' });
    // 必须在「超管票据门禁」之前读取 body：gateSuperTicket(req, me, body) 依赖 body 取票据，
    // 此前把 const body 声明放在门禁之后，触发 TDZ（Cannot access 'body' before initialization）→ 500 内部错误。
    const body = await readBody(req, undefined, res);
    // 回归测试逃生口：与「功能开关」类一致（POKER_CONFIG_AUTH_DISABLED=1 时免票据）
    if (process.env.POKER_CONFIG_AUTH_DISABLED !== '1') {
      const g = gateSuperTicket(req, me, body);
      if (!g.ok) return sendJSON(res, 403, { ok: false, needSuperAuth: true, error: g.error || '重启端口服务需超级管理员身份验证' });
    }
    logOperation(me, 'restart_listener', { context: `重启端口服务（目标端口 ${parseInt(serverConfig.httpPort, 10) || 80}）` });
    const target = Math.max(1, Math.min(65535, parseInt(serverConfig.httpPort, 10) || 80));
    // 先回 200 再异步重启（连接会被断开，响应可能发不完全——尽力而为）
    try { sendJSON(res, 200, { ok: true, restarting: true, targetPort: target }); } catch (e) { /* ignore */ }
    setTimeout(() => {
      try {
        PORT = target;
        listenAttempt = 0; retrying = false; hostIdx = 0; eaccesStreak = 0; allInterfacesBlocked = false;
        process.env.PORT = String(PORT);
        try {
          if (wss) wss.close();
          server.close(() => {
            console.log(`[i] 端口服务已停止，正在以端口 ${PORT} 重新启动...`);
            tryListen();
            httpsStarted = false;
            startHttpsListener();
          });
        } catch (e2) {
          console.error('[!] 重启端口服务失败:', e2 && e2.message);
          tryListen();
        }
      } catch (e3) { console.error('[!] 重启端口服务异常:', e3 && e3.message); }
    }, 300);
    return;
  }

  // 每个榜单的「段位说明」：自带默认文案，管理员可逐个榜单自定义（尤其自定义积分榜 / 独立榜单）
  if (method === 'GET' && pathname === '/api/admin/board-guides') {
    const me = requireAdmin(req);
    if (!me) return sendJSON(res, 401, { error: '未授权：请先登录管理后台' });
    const ids = RANK_ALL_BOARD_IDS();
    return sendJSON(res, 200, {
      ok: true,
      guides: Object.assign({}, serverConfig.boardGuides || {}),
      boards: ids.map(id => {
        const isMetric = !!RANK_METRIC_BOARDS[id];
        const isMaster = id === MASTER_BOARD_ID;
        const st = scoreTypeById(id, { includeArchived: true });
        const g = boardGuideOf(id);
        return {
          id,
          // 名称 / 图标与 /api/rankings、/api/admin/board-seasons 完全一致（否则后台看不到「大师赛」榜）
          name: id === 'points' ? '积分' : (isMaster ? MASTER_BOARD_NAME : (isMetric ? RANK_METRIC_BOARDS[id].name : (st ? st.name : id))),
          icon: isMaster ? MASTER_BOARD_ICON : (isMetric ? RANK_METRIC_BOARDS[id].icon : (st ? st.icon : '⭐')),
          unit: RANK_BOARD_UNITS[id] || '分',
          metric: isMetric,
          master: isMaster,
          builtin: id === 'points',
          customized: !!(serverConfig.boardGuides || {})[id],
          intro: g.intro,
          tiers: g.tiers,
          tiersAreRanking: !!g.tiersAreRanking,
          source: g.source,
        };
      }),
    });
  }
  if (method === 'POST' && pathname === '/api/admin/board-guides') {
    const me = requireAdmin(req);
    if (!me) return sendJSON(res, 401, { error: '未授权：请先登录管理后台' });
    const body = await readBody(req, undefined, res);
    const board = String(body.board || '').trim();
    if (!RANK_ALL_BOARD_IDS().includes(board)) return sendJSON(res, 400, { error: '未知榜单' });
    const map = Object.assign({}, serverConfig.boardGuides || {});
    if (body.reset) {
      delete map[board];
    } else {
      const intro = String(body.intro || '').trim().slice(0, 1200);
      const tiers = Array.isArray(body.tiers)
        ? body.tiers
            .filter(t => t && String(t.name || '').trim())
            .slice(0, 12)
            .map(t => ({
              icon: String(t.icon || '🏅').slice(0, 4),
              name: String(t.name).trim().slice(0, 20),
              min: Math.max(0, parseInt(t.min, 10) || 0),
              color: /^#[0-9a-fA-F]{3,8}$/.test(String(t.color || '')) ? t.color : '#7E57C2',
              desc: String(t.desc || '').trim().slice(0, 80),
            }))
        : [];
      map[board] = { intro, tiers, updatedAt: new Date().toISOString() };
    }
    serverConfig.boardGuides = map;
    saveJSON(CONFIG_FILE, serverConfig);
    broadcast({ type: 'board_guides_updated' });
    const g = boardGuideOf(board);
    logOperation(me, 'update_board_guides', {
      context: body.reset ? `恢复「${g.source === 'builtin' ? board : board}」榜单的默认段位说明` : `更新榜单段位说明（${board}）`,
      meta: { board, reset: !!body.reset },
    });
    return sendJSON(res, 200, { ok: true, guides: map, guide: g });
  }

  // 防刷分（反作弊）：总开关 + 阈值。属「功能开关」类，门禁规则同邮件 / 短信服务：
  // 仅「原本关闭 → 本次开启」免超管二次验证；其余（关闭 / 改参数）一律需票据。
  if (method === 'GET' && pathname === '/api/admin/anti-farm') {
    const me = requireAdmin(req);
    if (!me) return sendJSON(res, 401, { error: '未授权：请先登录管理后台' });
    return sendJSON(res, 200, {
      ok: true,
      config: Object.assign(ANTI_FARM_DEFAULT(), serverConfig.antiFarm || {}),
      // 规则说明（后台直接展示，改规则时只改这里）
      rules: [
        { key: 'maxConcurrent', title: '多场并发刷分', desc: '同一选手在时间窗内同时参加多场比赛并拿到名次时，超出的场次不计奖励积分' },
        { key: 'minDurationMinutes', title: '比赛时长过短', desc: '单场从开赛到结束过快（低于下限）时不结算积分' },
        { key: 'minPlayers', title: '参赛人数过少', desc: '本场实际参赛人数低于下限时不结算积分' },
        { key: 'maxWinsPerDay', title: '短时间连续夺冠', desc: '24 小时内夺冠次数达到上限后，超出的冠军场次不计积分（0 = 不限制）' },
      ],
    });
  }
  if (method === 'POST' && pathname === '/api/admin/anti-farm') {
    const me = requireAdmin(req);
    if (!me) return sendJSON(res, 401, { error: '未授权：请先登录管理后台' });
    const body = await readBody(req, undefined, res);
    const prev = Object.assign(ANTI_FARM_DEFAULT(), serverConfig.antiFarm || {});
    const num = (v, def, min, max) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : def; };
    const next = {
      enabled: !!body.enabled,
      windowMinutes: num(body.windowMinutes, prev.windowMinutes, 0, 1440),
      maxConcurrent: num(body.maxConcurrent, prev.maxConcurrent, 0, 100),
      minDurationMinutes: num(body.minDurationMinutes, prev.minDurationMinutes, 0, 1440),
      minPlayers: num(body.minPlayers, prev.minPlayers, 0, 100),
      maxWinsPerDay: num(body.maxWinsPerDay, prev.maxWinsPerDay, 0, 100),
    };
    const changed = JSON.stringify(prev) !== JSON.stringify(next);
    if (changed && toggleNeedsTicket(prev.enabled, { enabled: next.enabled })) {
      const g = gateSuperTicket(req, me, body);
      if (!g.ok) return sendJSON(res, 403, { ok: false, needSuperAuth: true, error: g.error || '修改防刷分机制需超级管理员身份验证' });
    }
    serverConfig.antiFarm = next;
    saveJSON(CONFIG_FILE, serverConfig);
    broadcast({ type: 'anti_farm_updated' });
    logOperation(me, 'update_anti_farm', {
      context: `${next.enabled ? '开启' : '关闭'}防刷分机制（并发上限 ${next.maxConcurrent} 场/${next.windowMinutes} 分钟 · 时长下限 ${next.minDurationMinutes} 分钟 · 人数下限 ${next.minPlayers} 人 · 每日夺冠上限 ${next.maxWinsPerDay || '不限'}）`,
      meta: next,
    });
    return sendJSON(res, 200, { ok: true, config: next });
  }

  // 每个榜单的默认赛季（config.boardSeasons）：逐个设置，或一键套用到全部榜单
  //  body = { board:'<榜单元id>', seasonId:'<赛季id>|__all__|' } 单榜单设置
  //       | { all:'<赛季id>|__all__|' }                          全部榜单设为同一赛季
  if (method === 'GET' && pathname === '/api/admin/board-seasons') {
    const me = requireAdmin(req);
    if (!me) return sendJSON(res, 401, { error: '未授权：请先登录管理后台' });
    // 榜单清单必须与 /api/rankings 完全一致（否则后台「榜单排名」页会看不到内置大师赛榜）
    const boards = [
      { id: 'points', name: '积分', icon: '⭐', unit: '分', builtin: true },
      { id: MASTER_BOARD_ID, name: MASTER_BOARD_NAME, icon: MASTER_BOARD_ICON, unit: '分', builtin: true, master: true, scope: 'master' },
    ].concat(
      customBoardsList().map(b => ({ id: b.id, name: b.name, icon: b.icon, unit: '分', custom: true, scope: 'custom', types: b.types, dateFrom: b.dateFrom, dateTo: b.dateTo, tournamentIds: b.tournamentIds })),
      boardScoreTypes().map(t => ({ id: t.id, name: t.name, icon: t.icon, color: t.color, unit: '分' })),
      Object.keys(RANK_METRIC_BOARDS).map(k => ({ id: k, name: RANK_METRIC_BOARDS[k].name, icon: RANK_METRIC_BOARDS[k].icon, unit: RANK_BOARD_UNITS[k] || '分', metric: true })));
    return sendJSON(res, 200, {
      ok: true, boards,
      boardSeasons: Object.assign({}, serverConfig.boardSeasons || {}),
      seasons: serverConfig.seasons || [],
      defaultSeasonId: serverConfig.defaultSeasonId || '',
    });
  }
  if (method === 'POST' && pathname === '/api/admin/board-seasons') {
    const me = requireAdmin(req);
    if (!me) return sendJSON(res, 401, { error: '未授权：请先登录管理后台' });
    const body = await readBody(req, undefined, res);
    const validSeason = (v) => {
      const s = String(v == null ? '' : v).trim();
      if (!s || s === '__default__') return '';
      if (s === '__all__') return '__all__';
      if (!(serverConfig.seasons || []).some(x => x && x.id === s)) return null; // null = 非法
      return s;
    };
    const map = Object.assign({}, serverConfig.boardSeasons || {});
    let affected = [];
    if (body && body.all !== undefined) {
      const v = validSeason(body.all);
      if (v === null) return sendJSON(res, 400, { error: '赛季不存在，请先在「赛季管理」中创建' });
      Object.keys(map).forEach(k => { delete map[k]; });
      if (v) { RANK_ALL_BOARD_IDS().forEach(id => { map[id] = v; }); affected = RANK_ALL_BOARD_IDS(); }
    } else if (body && body.board) {
      const board = String(body.board).trim();
      if (!RANK_ALL_BOARD_IDS().includes(board)) return sendJSON(res, 400, { error: '未知榜单' });
      const v = validSeason(body.seasonId);
      if (v === null) return sendJSON(res, 400, { error: '赛季不存在，请先在「赛季管理」中创建' });
      if (v) map[board] = v; else delete map[board];
      affected = [board];
    } else {
      return sendJSON(res, 400, { error: '缺少 board 或 all 参数' });
    }
    serverConfig.boardSeasons = map;
    _respCache.clear();   // 榜单配置变化 → 立即失效
    saveJSON(CONFIG_FILE, serverConfig);
    broadcast({ type: 'board_seasons_updated' });
    const nameOf = (id) => {
      if (id === 'points') return '积分';
      if (RANK_METRIC_BOARDS[id]) return RANK_METRIC_BOARDS[id].name;
      const t = scoreTypesList({ includeArchived: true }).find(x => x.id === id);
      return t ? t.name : id;
    };
    const seasonLabel = (sid) => sid === '__all__' ? '终身累计' : ((serverConfig.seasons || []).find(s => s && s.id === sid) || {}).name || '默认最新赛季';
    logOperation(me, 'update_board_seasons', {
      context: body && body.all !== undefined
        ? `将全部榜单（${affected.length} 个）默认赛季设为「${seasonLabel(validSeason(body.all))}」`
        : `将「${nameOf(affected[0])}」榜单默认赛季设为「${seasonLabel(validSeason(body.seasonId))}」`,
      meta: { affected, map },
    });
    return sendJSON(res, 200, { ok: true, boardSeasons: map, affected });
  }

  // ─── 自定义榜单：管理员按「赛事组合」自定义排行榜（新建 / 编辑 / 删除）───
  if (method === 'GET' && pathname === '/api/admin/custom-boards') {
    const me = requireAdmin(req);
    if (!me) return sendJSON(res, 401, { error: '未授权：请先登录管理后台' });
    return sendJSON(res, 200, {
      ok: true,
      boards: customBoardsList(),
      // 可选赛事类型（按类型统计，而非单场赛事）
      types: CUSTOM_BOARD_TYPES,
    });
  }
  if (method === 'POST' && pathname === '/api/admin/custom-boards') {
    const me = requireAdmin(req);
    if (!me) return sendJSON(res, 401, { error: '未授权：请先登录管理后台' });
    const body = await readBody(req, 512 * 1024, res);
    const action = String((body && body.action) || 'create');
    const list = customBoardsList();
    if (action === 'create' || action === 'update') {
      const name = String((body && body.name) || '').trim();
      if (!name) return sendJSON(res, 400, { error: '请填写榜单名称' });
      if (name.length > 20) return sendJSON(res, 400, { error: '榜单名称不超过 20 字' });
      const validTypes = new Set(CUSTOM_BOARD_TYPES.map(t => t.id));
      const rawTypes = Array.isArray(body && body.types) ? body.types.map(x => String(x)) : [];
      const types = Array.from(new Set(rawTypes.filter(t => validTypes.has(t))));
      // 兼容：未传 types 但仍传 tournamentIds 的老调用方
      if (!types.length && Array.isArray(body && body.tournamentIds)) {
        const validTids = new Set((tournaments || []).map(t => String(t.id)));
        const ids = Array.from(new Set(body.tournamentIds.map(x => String(x)).filter(id => validTids.has(id))));
        if (ids.length) {
          const id0 = action === 'update' ? String((body && body.id) || '') : genId('cb');
          const prev0 = list.find(b => b.id === id0) || {};
          const rec0 = {
            id: id0, name, icon: String((body && body.icon) || '🏅').slice(0, 4),
            types: [], tournamentIds: ids,
            dateFrom: String((body && body.dateFrom) || ''), dateTo: String((body && body.dateTo) || ''),
            seasonId: String((body && body.seasonId) || ''),
            createdAt: prev0.createdAt || new Date().toISOString(), updatedAt: new Date().toISOString(),
          };
          serverConfig.customBoards = list.filter(b => b.id !== id0).concat([rec0]);
          _respCache.clear(); saveJSON(CONFIG_FILE, serverConfig);
          broadcast({ type: 'custom_boards_updated' });
          return sendJSON(res, 200, { ok: true, boards: customBoardsList(), id: id0 });
        }
      }
      if (!types.length) return sendJSON(res, 400, { error: '请至少勾选一个赛事类型' });
      const dateFrom = String((body && body.dateFrom) || '').slice(0, 10);
      const dateTo = String((body && body.dateTo) || '').slice(0, 10);
      if (dateFrom && !/^\d{4}-\d{2}-\d{2}$/.test(dateFrom)) return sendJSON(res, 400, { error: '开始日期格式不正确' });
      if (dateTo && !/^\d{4}-\d{2}-\d{2}$/.test(dateTo)) return sendJSON(res, 400, { error: '结束日期格式不正确' });
      if (dateFrom && dateTo && dateFrom > dateTo) return sendJSON(res, 400, { error: '开始日期不能晚于结束日期' });
      const id = action === 'update' ? String((body && body.id) || '') : genId('cb');
      if (action === 'update' && !list.some(b => b.id === id)) return sendJSON(res, 400, { error: '榜单不存在' });
      if (list.some(b => b.id !== id && b.name === name)) return sendJSON(res, 400, { error: '已存在同名的自定义榜单' });
      const prev = list.find(b => b.id === id) || {};
      const rec = {
        id, name,
        icon: String((body && body.icon) || '🏅').slice(0, 4),
        types, dateFrom, dateTo,
        seasonId: String((body && body.seasonId) || ''),
        createdAt: prev.createdAt || new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      serverConfig.customBoards = list.filter(b => b.id !== id).concat([rec]);
    _respCache.clear();   // 榜单配置变化 → 立即失效
      saveJSON(CONFIG_FILE, serverConfig);
      broadcast({ type: 'custom_boards_updated' });
      logOperation(me, action === 'update' ? 'update_custom_board' : 'create_custom_board', {
        context: `${action === 'update' ? '更新' : '新建'}自定义榜单「${name}」（类型：${types.join('、')}${dateFrom || dateTo ? `，${dateFrom || '不限'}~${dateTo || '不限'}` : ''}）`,
        meta: { id, types, dateFrom, dateTo },
      });
      return sendJSON(res, 200, { ok: true, boards: customBoardsList(), id });
    }
    if (action === 'delete') {
      const id = String((body && body.id) || '');
      const hit = list.find(b => b.id === id);
      if (!hit) return sendJSON(res, 400, { error: '榜单不存在' });
      serverConfig.customBoards = list.filter(b => b.id !== id);
    _respCache.clear();   // 榜单配置变化 → 立即失效
      if (serverConfig.boardSeasons && serverConfig.boardSeasons[id]) delete serverConfig.boardSeasons[id];
      saveJSON(CONFIG_FILE, serverConfig);
      broadcast({ type: 'custom_boards_updated' });
      logOperation(me, 'delete_custom_board', { context: `删除自定义榜单「${hit.name}」`, meta: { id } });
      return sendJSON(res, 200, { ok: true, boards: customBoardsList() });
    }
    return sendJSON(res, 400, { error: '未知操作' });
  }

  // ─── 特殊奖品（月赛等文字奖品）：不自动发放，由管理员手动发放并在此登记 ───
  if (method === 'GET' && pathname === '/api/admin/special-prizes/pending') {
    const me = requireAdmin(req);
    if (!me) return sendJSON(res, 401, { error: '未授权：请先登录管理后台' });
    const rows = [];
    for (const u of users) {
      for (const h of (u.history || [])) {
        if (!h || !h.specialPrize || h.specialPrizeIssued) continue;
        rows.push({
          userId: u.id, nickname: u.nickname || '', memberNo: u.memberNo || 0,
          tournamentId: h.tournamentId || '', tournamentName: h.tournamentName || '',
          date: h.date || h.finishedAt || '', position: h.position || 0,
          prize: h.specialPrize,
        });
      }
    }
    rows.sort((a, b) => String(b.date).localeCompare(String(a.date)));
    return sendJSON(res, 200, { ok: true, pending: rows.slice(0, 500), total: rows.length });
  }
  if (method === 'POST' && pathname === '/api/admin/special-prizes/issue') {
    const me = requireAdmin(req);
    if (!me) return sendJSON(res, 401, { error: '未授权：请先登录管理后台' });
    const body = await readBody(req, undefined, res);
    const userId = String((body && body.userId) || '');
    const tid = String((body && body.tournamentId) || '');
    const u = users.find(x => x.id === userId);
    if (!u) return sendJSON(res, 400, { error: '用户不存在' });
    const rec = (u.history || []).find(h => h && String(h.tournamentId) === tid && h.specialPrize);
    if (!rec) return sendJSON(res, 400, { error: '该选手在此赛事没有特殊奖品记录' });
    if (rec.specialPrizeIssued) return sendJSON(res, 200, { ok: true, already: true });
    rec.specialPrizeIssued = true;
    rec.specialPrizeIssuedAt = new Date().toISOString();
    rec.specialPrizeIssuedBy = (me && (me.username || me.name)) || '';
    saveUsers();
    logOperation(me, 'issue_special_prize', {
      context: `发放特殊奖品「${rec.specialPrize}」给「${u.nickname || u.id}」（${rec.tournamentName || tid}）`,
      meta: { userId, tournamentId: tid, prize: rec.specialPrize },
    });
    return sendJSON(res, 200, { ok: true });
  }

  if (method === 'GET' && pathname === '/api/admin/seasons') {
    const me = requireAdmin(req);
    if (!me) return sendJSON(res, 401, { error: '未授权：请先登录管理后台' });
    return sendJSON(res, 200, { ok: true, seasons: serverConfig.seasons || [], defaultSeasonId: serverConfig.defaultSeasonId || '' });
  }
  // 设置赛季列表（整体替换，由前端负责增量编辑后提交完整数组）
  if (method === 'POST' && pathname === '/api/admin/seasons') {
    const me = requireAdmin(req);
    if (!me) return sendJSON(res, 401, { error: '未授权：请先登录管理后台' });
    const body = await readBody(req, undefined, res);
    const list = Array.isArray(body.seasons) ? body.seasons : null;
    if (!list) return sendJSON(res, 400, { error: 'seasons 必须为数组' });
    // 校验：每项需 id/name/startAt/endAt；id 唯一；结束须晚于开始
    const seen = new Set();
    for (const s of list) {
      if (!s || typeof s.id !== 'string' || !s.id) return sendJSON(res, 400, { error: '每一项赛季需有非空 id' });
      if (seen.has(s.id)) return sendJSON(res, 400, { error: '赛季 id 重复：' + s.id });
      seen.add(s.id);
      if (!s.name || typeof s.name !== 'string') return sendJSON(res, 400, { error: '赛季需有名称：' + s.id });
      const a = new Date(s.startAt).getTime(), b = new Date(s.endAt).getTime();
      if (!isFinite(a) || !isFinite(b)) return sendJSON(res, 400, { error: '赛季起止时间无效：' + s.id });
      if (b <= a) return sendJSON(res, 400, { error: '赛季结束时间须晚于开始时间：' + s.id });
    }
    serverConfig.seasons = list.map(s => ({
      id: s.id,
      name: String(s.name),
      startAt: s.startAt,
      endAt: s.endAt,
      note: typeof s.note === 'string' ? s.note : '',
      archived: !!s.archived,
      createdAt: s.createdAt || new Date().toISOString(),
      createdBy: s.createdBy || (me.username || me.phone || me.id),
    }));
    const def = typeof body.defaultSeasonId === 'string' ? body.defaultSeasonId : '';
    serverConfig.defaultSeasonId = (def && seen.has(def)) ? def : '';
    saveJSON(CONFIG_FILE, serverConfig);
    migrateSeasonIds(); // 赛季配置变更后重跑回填，让新增 / 调整的赛季立即对存量战绩生效
    const _defName = (serverConfig.seasons.find(s => s.id === serverConfig.defaultSeasonId) || {}).name || '';
    logOperation(me, 'update_seasons', {
      context: `更新赛季配置（共 ${serverConfig.seasons.length} 个赛季${_defName ? `，默认赛季「${_defName}」` : '，未设默认赛季'}）`,
      meta: { count: serverConfig.seasons.length, defaultSeasonId: serverConfig.defaultSeasonId || '', ids: serverConfig.seasons.map(s => s.id) },
    });
    console.log('[*] 赛季配置已更新（' + serverConfig.seasons.length + ' 个赛季，操作人：' + (me.username || me.phone || me.id) + '）');
    return sendJSON(res, 200, { ok: true, seasons: serverConfig.seasons, defaultSeasonId: serverConfig.defaultSeasonId });
  }

  // 全站通知（公告）-----------------------------------------
  // 读取通知配置（仅管理员）
  if (method === 'GET' && pathname === '/api/admin/notice') {
    const me = requireAdmin(req);
    if (!me) return sendJSON(res, 401, { error: '未授权：请先登录管理后台' });
    return sendJSON(res, 200, {
      ok: true,
      notice: serverConfig.notice || { enabled: false, title: '', content: '', images: [], attachments: [], updatedAt: '' },
    });
  }
  // 上传通知素材（图片 / 文档附件）：base64 dataURL → 落 DATA_DIR/notice-files
  if (method === 'POST' && pathname === '/api/admin/notice/upload') {
    const me = requireAdmin(req);
    if (!me) return sendJSON(res, 401, { error: '未授权：请先登录管理后台' });
    const body = await readBody(req, 44 * 1024 * 1024, res); // base64 膨胀：容纳 30MB 风采视频
    const kind = body.kind === 'image' ? 'image' : (body.kind === 'video' ? 'video' : 'file');
    const dataUrl = String(body.dataUrl || '');
    if (kind === 'image' && !NOTICE_IMG_DATAURL.test(dataUrl)) {
      return sendJSON(res, 400, { error: '图片仅支持 PNG / JPG / GIF / WEBP / BMP 格式' });
    }
    if (kind === 'video' && !NOTICE_VIDEO_DATAURL.test(dataUrl)) {
      return sendJSON(res, 400, { error: '视频仅支持 MP4 / WEBM / MOV / M4V / OGG 格式' });
    }
    const m = /^data:([^;,]+)?(;base64)?,([\s\S]*)$/.exec(dataUrl);
    if (!m) return sendJSON(res, 400, { error: '文件内容格式不正确（需 dataURL）' });
    const buf = Buffer.from(m[3], 'base64');
    if (!buf.length) return sendJSON(res, 400, { error: '文件内容为空' });
    const limit = kind === 'video' ? NOTICE_VIDEO_MAX : NOTICE_FILE_MAX;
    if (buf.length > limit) {
      return sendJSON(res, 400, { error: `单个${kind === 'video' ? '视频' : '文件'}不得超过 ${Math.round(limit / 1024 / 1024)}MB` });
    }
    const name = safeNoticeFileName(body.name || (kind === 'image' ? 'image.png' : 'file'));
    const id = genId('nf');
    try {
      fs.writeFileSync(path.join(noticeFileDir(), id + '__' + name), buf);
    } catch (e) {
      return sendJSON(res, 500, { error: '文件写入失败：' + (e.message || e) });
    }
    const ext = path.extname(name).toLowerCase();
    return sendJSON(res, 200, {
      ok: true,
      file: { id, name, size: buf.length, mime: NOTICE_FILE_MIME[ext] || 'application/octet-stream', url: noticeFileUrl(id) },
    });
  }
  // 读取通知素材：图片内联预览 / 文档下载（?dl=1 强制下载）
  if (method === 'GET' && pathname.startsWith('/api/notice-file/')) {
    const id = decodeURIComponent(pathname.slice('/api/notice-file/'.length));
    if (!/^nf_[0-9a-z_]+$/i.test(id)) return sendJSON(res, 400, { error: '文件标识无效' });
    const f = findNoticeFile(id);
    if (!f) return sendJSON(res, 404, { error: '文件不存在或已删除' });
    const inline = url.searchParams.get('dl') !== '1';
    const baseHeaders = {
      'Content-Type': f.mime,
      'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f.name)}`,
      'Cache-Control': 'public, max-age=86400',
      'Access-Control-Allow-Origin': '*',
      'Accept-Ranges': 'bytes',
    };
    // 支持 HTTP Range（206 分段）：小程序 / 移动端 <video> 必须靠它才能播放与拖动进度，
    // 否则整段传输会被播放器判为「无法播放 / 一直在缓冲」。
    const range = req.headers.range;
    if (range) {
      const mm = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
      if (mm) {
        const total = f.size;
        let start = mm[1] === '' ? null : parseInt(mm[1], 10);
        let end = mm[2] === '' ? null : parseInt(mm[2], 10);
        if (start === null && end !== null) { start = Math.max(0, total - end); end = total - 1; } // 后缀范围 bytes=-N
        else { if (start === null) start = 0; if (end === null || end >= total) end = total - 1; }
        if (isNaN(start) || isNaN(end) || start > end || start >= total) {
          res.writeHead(416, { 'Content-Range': `bytes */${total}`, 'Accept-Ranges': 'bytes' });
          res.end();
          return true;
        }
        res.writeHead(206, Object.assign({}, baseHeaders, {
          'Content-Range': `bytes ${start}-${end}/${total}`,
          'Content-Length': end - start + 1,
        }));
        fs.createReadStream(f.full, { start, end }).pipe(res);
        return true;
      }
    }
    res.writeHead(200, Object.assign({}, baseHeaders, { 'Content-Length': f.size }));
    fs.createReadStream(f.full).pipe(res);
    return true;
  }
  // 保存通知配置（仅管理员）：开关 + 标题 + 正文 + 图片 + 附件
  if (method === 'POST' && pathname === '/api/admin/notice') {
    const me = requireAdmin(req);
    if (!me) return sendJSON(res, 401, { error: '未授权：请先登录管理后台' });
    const body = await readBody(req, 2 * 1024 * 1024, res);
    const n = (body && body.notice) ? body.notice : (body || {});
    const enabled = !!n.enabled;
    const title = typeof n.title === 'string' ? n.title.slice(0, 60) : '';
    const content = typeof n.content === 'string' ? n.content.slice(0, 4000) : '';
    const normFiles = (arr) => (Array.isArray(arr) ? arr : []).map(x => ({
      id: String((x && x.id) || '').trim(),
      name: String((x && x.name) || '').slice(0, 120),
      size: Math.max(0, Number((x && x.size) || 0)),
      mime: String((x && x.mime) || '').slice(0, 120),
    })).filter(x => /^nf_[0-9a-z_]+$/i.test(x.id));
    // 旧版后台（浏览器缓存未刷新）保存时不带 images/attachments 字段——
    // 此时**保留**既有素材，避免误清空 + 误删磁盘文件；新版界面明确传空数组 = 主动清空。
    const hasFileFields = Array.isArray(n.images) || Array.isArray(n.attachments);
    const prev = serverConfig.notice || {};
    const images = hasFileFields ? normFiles(n.images).slice(0, 9) : (prev.images || []).slice(0, 9);
    const attachments = hasFileFields ? normFiles(n.attachments).slice(0, 9) : (prev.attachments || []).slice(0, 9);
    if (enabled && !content.trim() && !images.length && !attachments.length) {
      return sendJSON(res, 400, { error: '开启通知时，请填写文字内容，或至少添加一张图片 / 一个附件' });
    }
    // 清理：config 中不再引用的素材文件一并删除，避免磁盘残留
    const keepIds = new Set([...images, ...attachments].map(x => x.id));
    [...(prev.images || []), ...(prev.attachments || [])].forEach(old => {
      const oid = old && old.id;
      if (!oid || keepIds.has(oid)) return;
      try { const f = findNoticeFile(oid); if (f) fs.unlinkSync(f.full); } catch (e) { /* 忽略 */ }
    });
    serverConfig.notice = { enabled, title, content, images, attachments, updatedAt: new Date().toISOString() };
    saveJSON(CONFIG_FILE, serverConfig);
    const extra = [];
    if (images.length) extra.push(`${images.length} 图`);
    if (attachments.length) extra.push(`${attachments.length} 附件`);
    logOperation(me, 'update_notice', {
      context: `更新全站通知（${enabled ? '已开启' : '已关闭'}${title ? `，标题「${title}」` : ''}${content ? `，正文 ${content.length} 字` : ''}${extra.length ? '，' + extra.join(' + ') : ''}）`,
      meta: { enabled, hasTitle: !!title, contentLength: content.length, images: images.length, attachments: attachments.length },
    });
    console.log('[*] 全站通知已更新（' + (enabled ? '已开启' : '已关闭') + '，操作人：' + (me.username || me.phone || me.id) + '）');
    return sendJSON(res, 200, { ok: true, notice: serverConfig.notice });
  }

  // 账号 -------
  // 账号名：3-20 位字母/数字/符号（不含中文），全局唯一；注册时可留空由系统生成默认账号名
  function isValidUsername(s) { return /^[A-Za-z0-9_.\-!#$%^&*+=]{3,20}$/.test(String(s == null ? '' : s).trim()); }
  // 生成默认账号名（可读前缀 player + 6 位随机），冲突则重试；用户登录后可自行修改一次
  function genDefaultUsername() {
    const chars = 'abcdefghijkmnpqrstuvwxyz23456789';
    for (let i = 0; i < 30; i++) {
      let s = 'player';
      for (let j = 0; j < 6; j++) s += chars[Math.floor(Math.random() * chars.length)];
      if (!findUserByUsername(s)) return s;
    }
    return 'u_' + Date.now().toString(36);
  }

  // 注册校验与建号：账号密码注册与手机验证码注册共用同一套规则，避免两条链路口径漂移。
  //  · 昵称、手机号、邮箱、密码 一律必填（与前端「必填项带 *」一致）
  //  · 账号名选填：留空自动生成默认账号名，用户可在「我的」里修改（仅一次）
  //  · 邮件服务就绪 → 校验邮箱验证码；短信服务就绪 → 校验手机验证码；均未就绪则自动放宽，避免注册被封死
  async function registerPlayerAccount(body) {
    const nickname = String(body.nickname || '').trim();
    const phone = String(body.phone || '').trim();
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');
    let username = String(body.username || '').trim();

    if (!nickname) return { error: '请输入昵称' };
    if (nickname.length > 20) return { error: '昵称不能超过 20 个字符' };
    if (username) {
      if (!isValidUsername(username)) return { error: '账号名需 3-20 位字母/数字/符号（不含中文）' };
      if (findUserByUsername(username)) return { error: '该账号名已被使用，请换一个' };
    } else {
      username = genDefaultUsername();
    }
    if (!isValidPhone(phone)) return { error: '请输入正确的 11 位手机号' };
    if (findUserByPhone(phone)) return { error: '该手机号已注册，请直接登录' };
    if (!isValidEmail(email)) return { error: '请输入正确的邮箱地址' };
    if (findUserByEmail(email)) return { error: '该邮箱已注册，请直接登录' };
    if (password.length < 6) return { error: '密码至少 6 位' };

    const emailReady = isEmailReady();
    const smsReady = phoneAuthOn();   // 注册时的手机验证码校验按「手机验证码开关」（而非服务商就绪状态）
    let emailVerified = false, phoneVerified = false;
    if (emailReady) {
      // body.code 为邮箱验证码（沿用旧字段名，兼容既有客户端）
      const ev = verifyEmailCode(email, body.emailCode || body.code, 'register');
      if (!ev.ok) return { error: '邮箱验证码：' + ev.error };
      emailVerified = true;
    }
    if (smsReady) {
      const pv = verifyPhoneCode(phone, body.phoneCode, 'register');
      if (!pv.ok) return { error: '手机验证码：' + pv.error };
      phoneVerified = true;
    }

    const user = {
      id: genId('u'),
      memberNo: nextMemberNo(),
      nickname,
      username,
      usernameChanged: false,           // 账号名是否已修改过（仅允许修改一次）
      phone,
      phoneVerified,                    // 短信就绪且验码成功 → 手机号已验证
      email,
      emailVerified,                    // 邮件就绪且验码成功 → 邮箱已验证
      emailNotify: { balanceConsume: false, subscribeFreq: 'none' },
      avatar: '',
      passwordHash: hashPassword(password),
      balance: 0,
      tickets: 0,
      monthlyTickets: 0,
      totalRecharge: 0,
      createdAt: new Date().toISOString(),
      token: genToken(),
      transactions: [],
    };
    users.push(user);
    saveUsers();
    if (emailReady) consumeEmailCode(email);
    if (smsReady) consumePhoneCode(phone);
    broadcastAccountUpdated();
    return { user };
  }

  if (method === 'POST' && pathname === '/api/register') {
    const body = await readBody(req, undefined, res);
    const r = await registerPlayerAccount(body);
    if (r.error) return sendJSON(res, 400, { error: r.error });
    logOperation(r.user, 'register', { targetUser: { id: r.user.id, nickname: r.user.nickname }, context: `注册账号（${maskPhone(r.user.phone)} · ${maskEmail(r.user.email)}）` });
    console.log(`[i] 注册成功: ${r.user.nickname}（${maskPhone(r.user.phone)} / ${maskEmail(r.user.email)}）`);
    return sendJSON(res, 200, { ok: true, token: r.user.token, user: publicUser(r.user) });
  }

  // 账号名修改：注册时留空会自动生成默认账号名，用户可在「我的」里自行修改 —— 仅允许一次
  if (method === 'POST' && pathname === '/api/me/rename-username') {
    const body = await readBody(req, undefined, res);
    const me = findUserByToken(body.token);
    if (!me) return sendJSON(res, 401, { error: '登录已失效，请重新登录' });
    if (isDisabled(me)) return sendJSON(res, 403, { error: '账号已被禁用，请联系管理员' });
    if (me.usernameChanged) return sendJSON(res, 400, { error: '账号名仅可修改一次，当前已修改过' });
    const username = String(body.username || '').trim();
    if (!isValidUsername(username)) return sendJSON(res, 400, { error: '账号名需 3-20 位字母/数字/符号（不含中文）' });
    if (username === me.username) return sendJSON(res, 400, { error: '新账号名与当前账号名相同，无需修改' });
    if (findUserByUsername(username)) return sendJSON(res, 400, { error: '该账号名已被使用，请换一个' });
    const oldName = me.username;
    me.username = username;
    me.usernameChanged = true;
    saveUsers();
    logOperation(me, 'rename_username', { context: `修改账号名：${oldName} → ${username}` });
    console.log(`[i] 修改账号名: ${me.nickname}（${oldName} → ${username}）`);
    return sendJSON(res, 200, { ok: true, user: publicUser(me) });
  }

  if (method === 'POST' && pathname === '/api/email/send-code') {
    const body = await readBody(req, undefined, res);
    const purposeRaw = String(body.purpose || 'register');
    // 白名单直接由「用途文案表」派生：登记了文案即可用，避免两处清单不同步
    // （历史上就出现过 admin-verify-for-phone 有文案却不在白名单、被拒「不支持的验证码用途」）
    if (!Object.prototype.hasOwnProperty.call(EMAIL_CODE_PURPOSE, purposeRaw)) return sendJSON(res, 400, { error: '不支持的验证码用途' });
    const purpose = purposeRaw;
    const email = String(body.email || '').trim().toLowerCase();
    if (!isValidEmail(email)) return sendJSON(res, 400, { error: '请输入正确的邮箱地址' });
    if (purpose === 'register' && findUserByEmail(email)) return sendJSON(res, 400, { error: '该邮箱已注册，请直接登录' });
    if (purpose === 'reset' && !findUserByEmail(email)) return sendJSON(res, 400, { error: '该邮箱未注册，无法找回密码' });
    if (purpose === 'login' && !findUserByEmail(email)) return sendJSON(res, 400, { error: '该邮箱未注册，无法登录' });
    if (purpose === 'bind') {
      // 绑定：调用方必须登录，邮箱不能被其他账号占用
      const me = findUserByToken(body.token);
      if (!me) return sendJSON(res, 401, { error: '请先登录' });
      const other = findUserByEmail(email);
      if (other && other.id !== me.id) return sendJSON(res, 400, { error: '该邮箱已被其他账号绑定' });
    }
    if (purpose === 'unbind') {
      const me = findUserByToken(body.token);
      if (!me) return sendJSON(res, 401, { error: '请先登录' });
      if (!me.email) return sendJSON(res, 400, { error: '当前账号尚未绑定邮箱，无需解绑' });
      if (me.email.toLowerCase() !== email) return sendJSON(res, 400, { error: '请填写当前账号已绑定的邮箱' });
    }
    if (purpose === 'admin-login') {
      // 管理员「验证码登录」：登录前调用，不要求管理员 token，只校验该邮箱确有对应管理员
      if (!isEmailReady()) return sendJSON(res, 400, { error: '邮件服务未就绪，暂无法用邮箱验证码登录：请先在「系统设置 → 邮件服务」配置 SMTP 并启用' });
      const a = findAdminByEmail(email);
      if (!a) return sendJSON(res, 400, { error: '该邮箱未绑定管理员账号（可在登录后到「系统设置 → 管理员管理」绑定）' });
      if (a.disabled) return sendJSON(res, 403, { error: '该管理员账号已被禁用，请联系超级管理员' });
    }
    if (purpose === 'admin-verify-for-phone') {
      // 互补（管理员）：用「已绑定邮箱」的验证码，作为更换管理员手机号的身份验证
      const me = requireAdmin(req);
      if (!me) return sendJSON(res, 401, { error: '请先登录后再操作' });
      const target = admins.find(a => a.id === body.adminId)
        || admins.find(a => String(a.username).trim() === String(body.adminUsername || '').trim())
        || admins.find(a => a.id === me.id);
      if (!target) return sendJSON(res, 400, { error: '管理员不存在' });
      if (target.id !== me.id && !me.isSuperAdmin && me.role !== 'superadmin' && me.role !== 'owner') {
        return sendJSON(res, 403, { error: '仅超级管理员可为他人换绑手机号' });
      }
      if (!target.email) return sendJSON(res, 400, { error: '该管理员尚未绑定邮箱，无法用邮箱验证身份' });
      if (String(target.email).toLowerCase() !== email) return sendJSON(res, 400, { error: '请填写该管理员已绑定的邮箱' });
    }
    if (purpose === 'verify-for-phone') {
      // 互补：用「已绑定邮箱」的验证码，作为更换手机号的身份验证
      const me = findUserByToken(body.token);
      if (!me) return sendJSON(res, 401, { error: '请先登录' });
      if (!me.email) return sendJSON(res, 400, { error: '当前账号尚未绑定邮箱，无法用邮箱验证身份' });
      if (String(me.email).toLowerCase() !== email) return sendJSON(res, 400, { error: '请填写当前账号已绑定的邮箱' });
    }
    if (purpose === 'bind-old') {
      // 更换邮箱第一步：验证码必须发往「当前已绑定的邮箱」，用于验证身份
      const me = findUserByToken(body.token);
      if (!me) return sendJSON(res, 401, { error: '请先登录' });
      if (!me.email) return sendJSON(res, 400, { error: '当前账号尚未绑定邮箱，无需身份验证' });
      if (me.email.toLowerCase() !== email) return sendJSON(res, 400, { error: '请填写当前账号已绑定的邮箱' });
    }
    if (purpose === 'admin-bind-old') {
      const me = requireAdmin(req);
      if (!me) return sendJSON(res, 401, { error: '请先登录后再操作' });
      const target = admins.find(a => a.id === body.adminId)
        || admins.find(a => String(a.username).trim() === String(body.adminUsername || '').trim())
        || admins.find(a => a.id === me.id);
      if (!target) return sendJSON(res, 400, { error: '管理员不存在' });
      if (target.id !== me.id && !me.isSuperAdmin && me.role !== 'superadmin' && me.role !== 'owner') {
        return sendJSON(res, 403, { error: '仅超级管理员可为他人换绑邮箱' });
      }
      if (!target.email) return sendJSON(res, 400, { error: '该管理员尚未绑定邮箱，无需身份验证' });
      if (target.email.toLowerCase() !== email) return sendJSON(res, 400, { error: '请填写该管理员已绑定的邮箱' });
    }
    if (purpose === 'admin-bind') {
      const me = requireAdmin(req);
      if (!me) return sendJSON(res, 401, { error: '请先登录后再操作' });
      const target = admins.find(a => a.id === body.adminId)
        || admins.find(a => String(a.username).trim() === String(body.adminUsername || '').trim())
        || admins.find(a => a.id === me.id);
      if (!target) return sendJSON(res, 400, { error: '管理员不存在' });
      if (target.id !== me.id && !me.isSuperAdmin && me.role !== 'superadmin' && me.role !== 'owner') {
        return sendJSON(res, 403, { error: '仅超级管理员可为他人绑定邮箱' });
      }
      const other = admins.find(a => a.id !== target.id && a.email && a.email.toLowerCase() === email);
      if (other) return sendJSON(res, 400, { error: '该邮箱已被其他管理员绑定' });
      const dupUser = findUserByEmail(email);
      if (dupUser) return sendJSON(res, 400, { error: '该邮箱已被选手账号绑定，请更换' });
    }
    if (purpose === 'admin-unbind') {
      const me = requireAdmin(req);
      if (!me) return sendJSON(res, 401, { error: '请先登录后再操作' });
      const target = admins.find(a => a.id === body.adminId)
        || admins.find(a => String(a.username).trim() === String(body.adminUsername || '').trim())
        || admins.find(a => a.id === me.id);
      if (!target) return sendJSON(res, 400, { error: '管理员不存在' });
      if (target.id !== me.id && !me.isSuperAdmin && me.role !== 'superadmin' && me.role !== 'owner') {
        return sendJSON(res, 403, { error: '仅超级管理员可为他人解绑邮箱' });
      }
      if (!target.email) return sendJSON(res, 400, { error: '该管理员尚未绑定邮箱' });
      if (target.email.toLowerCase() !== email) return sendJSON(res, 400, { error: '请填写该管理员已绑定的邮箱' });
    }
    const r = await issueEmailCode(email, purpose);
    if (!r.ok) return sendJSON(res, 400, { error: r.error });
    return sendJSON(res, 200, { ok: true });
  }

  // 测试模式辅助：仅在 jsonTransport（测试模式）下可读取最近一次验证码（便于自动化回归）
  if (method === 'POST' && pathname === '/api/email/peek-code') {
    if (!serverConfig.email || !serverConfig.email.jsonTransport) return sendJSON(res, 403, { error: '仅测试模式(jsonTransport)可用' });
    const email = String((await readBody(req, undefined, res)).email || '').trim().toLowerCase();
    const rec = emailCodes.get(email);
    if (!rec) return sendJSON(res, 404, { error: '无验证码' });
    return sendJSON(res, 200, { ok: true, code: rec.code, purpose: rec.purpose, expires: rec.expires });
  }

  // 测试模式辅助：读取「模拟发件箱」——核对每类邮件实际发出的 主题 / 正文 是否与该用途匹配
  if (method === 'POST' && pathname === '/api/email/peek-outbox') {
    const me = requireAdmin(req);
    if (!me) return sendJSON(res, 401, { error: '请先登录后再操作' });
    if (!serverConfig.email || !serverConfig.email.jsonTransport) return sendJSON(res, 403, { error: '仅测试模式(jsonTransport)可用' });
    const body = await readBody(req, undefined, res);
    const limit = Math.min(50, Math.max(1, parseInt(body.limit, 10) || 10));
    const to = String(body.to || '').trim().toLowerCase();
    const list = to ? emailOutbox.filter(x => x.to.toLowerCase() === to) : emailOutbox;
    return sendJSON(res, 200, { ok: true, total: emailOutbox.length, list: list.slice(0, limit) });
  }

  // 验证码「用途 → 文案」自查（管理端）：一键核对每类验证码邮件的标题 / 动作描述，
  // 用于排掉「身份验证却写成注册验证码」这类张冠李戴（曾因用途漏登记而落到 register 兜底）。
  if (method === 'POST' && pathname === '/api/email/code-preview') {
    const me = requireAdmin(req);
    if (!me) return sendJSON(res, 401, { error: '请先登录后再操作' });
    const body = await readBody(req, undefined, res);
    const only = String(body.purpose || '').trim();
    const clubName = serverConfig.clubName || '智竞俱乐部';
    const samples = [];
    Object.keys(EMAIL_CODE_PURPOSE).forEach((k) => {
      const m = EMAIL_CODE_PURPOSE[k];
      samples.push({ channel: 'email', purpose: k, title: m.title, action: m.action, subject: `【${clubName}】${m.title}`, text: emailCodeText(m, '000000') });
    });
    Object.keys(PHONE_CODE_PURPOSE).forEach((k) => {
      const m = PHONE_CODE_PURPOSE[k];
      samples.push({ channel: 'phone', purpose: k, title: m.title, action: m.action, subject: `【${clubName}】${m.title}`, text: smsCodeText(m, '000000', smsConfig().ttlSec) });
    });
    const list = only ? samples.filter(x => x.purpose === only) : samples;
    return sendJSON(res, 200, { ok: true, list });
  }

  if (method === 'POST' && pathname === '/api/reset-password') {
    const body = await readBody(req, undefined, res);
    const email = String(body.email || '').trim().toLowerCase();
    const code = String(body.code || '').trim();
    const newPwd = String(body.newPassword || '');
    const user = findUserByEmail(email);
    if (!user) return sendJSON(res, 400, { error: '该邮箱未注册' });
    const cv = verifyEmailCode(email, code, 'reset');
    if (!cv.ok) return sendJSON(res, 400, { error: cv.error });
    if (newPwd.length < 6) return sendJSON(res, 400, { error: '新密码至少 6 位' });
    user.passwordHash = hashPassword(newPwd);
    user.token = null; // 令所有旧登录会话失效
    consumeEmailCode(email);
    saveUsers();
    console.log(`[i] 邮箱验证码重置密码: ${user.nickname} (${email})`);
    return sendJSON(res, 200, { ok: true });
  }

  if (method === 'POST' && pathname === '/api/login-email-code') {
    const body = await readBody(req, undefined, res);
    const email = String(body.email || '').trim().toLowerCase();
    const code = String(body.code || '').trim();
    const user = findUserByEmail(email);
    if (!user) return sendJSON(res, 400, { error: '该邮箱未注册' });
    if (!user.emailVerified) return sendJSON(res, 400, { error: '该邮箱未验证，请先完成邮箱验证或用账号密码登录' });
    const cv = verifyEmailCode(email, code, 'login');
    if (!cv.ok) return sendJSON(res, 400, { error: cv.error });
    if (isDisabled(user)) return sendJSON(res, 403, { error: '账号已被禁用，请联系管理员' });
    user.token = genToken();
    user.lastLoginAt = new Date().toISOString();
    consumeEmailCode(email);
    saveUsers();
    console.log(`[i] 邮箱验证码登录: ${user.nickname} (${email})`);
    return sendJSON(res, 200, { ok: true, token: user.token, user: publicUser(user) });
  }

  if (method === 'POST' && pathname === '/api/me/bind-email') {
    const body = await readBody(req, undefined, res);
    const me = findUserByToken(body.token);
    if (!me) return sendJSON(res, 401, { error: '登录已失效，请重新登录' });
    if (isDisabled(me)) return sendJSON(res, 403, { error: '账号已被禁用，请联系管理员' });
    const email = String(body.email || '').trim().toLowerCase();
    if (!email) return sendJSON(res, 400, { error: '请填写新邮箱（解绑请用 /api/me/unbind-email）' });
    if (!isValidEmail(email)) return sendJSON(res, 400, { error: '请输入正确的邮箱地址' });
    const code = String(body.code || '').trim();
    if (!code) return sendJSON(res, 400, { error: '请输入邮箱验证码' });
    const cv = verifyEmailCode(email, code, 'bind');
    if (!cv.ok) return sendJSON(res, 400, { error: cv.error });
    // 换绑（当前已有邮箱）必须先完成「当前邮箱」身份验证，持一次性票据才允许；
    // 首次绑定（当前无邮箱）无需票据。
    const replacing = !!me.email;
    if (replacing) {
      const tv = verifyEmailChangeTicket(body.changeTicket, 'user', me.id, me.email);
      if (!tv.ok) return sendJSON(res, 400, { error: tv.error });
    }
    const other = findUserByEmail(email);
    if (other && other.id !== me.id) return sendJSON(res, 400, { error: '该邮箱已被其他账号绑定' });
    const oldEmail = me.email || '';
    me.email = email;
    me.emailVerified = true;
    if (!me.emailNotify || typeof me.emailNotify !== 'object') me.emailNotify = { balanceConsume: false, subscribeFreq: 'none' };
    consumeEmailCode(email);
    if (replacing) consumeEmailChangeTicket(body.changeTicket);
    saveUsers();
    broadcastAccountUpdated();
    if (replacing && oldEmail) notifyEmailSecurityChange(oldEmail, email, '');
    logOperation(me, 'bind_email', { targetUser: { id: me.id, nickname: me.nickname }, context: `${replacing ? '更换' : '绑定'}邮箱：${oldEmail ? maskEmail(oldEmail) + ' → ' : ''}${maskEmail(email)}` });
    console.log(`[i] 账号绑定邮箱: ${me.nickname} (${oldEmail ? oldEmail + ' → ' : ''}${email})`);
    return sendJSON(res, 200, { ok: true, user: publicUser(me) });
  }

  // 更换邮箱第一步：验证「当前已绑定邮箱」的身份，通过后签发一次性换绑票据
  if (method === 'POST' && pathname === '/api/me/verify-current-email') {
    const body = await readBody(req, undefined, res);
    const me = findUserByToken(body.token);
    if (!me) return sendJSON(res, 401, { error: '登录已失效，请重新登录' });
    if (isDisabled(me)) return sendJSON(res, 403, { error: '账号已被禁用，请联系管理员' });
    if (!me.email) return sendJSON(res, 400, { error: '当前账号尚未绑定邮箱，无需身份验证' });
    const code = String(body.code || '').trim();
    if (!code) return sendJSON(res, 400, { error: '请输入当前邮箱收到的验证码' });
    const cv = verifyEmailCode(me.email, code, 'bind-old');
    if (!cv.ok) return sendJSON(res, 400, { error: cv.error });
    consumeEmailCode(me.email);
    const changeTicket = issueEmailChangeTicket('user', me.id, me.email);
    console.log(`[i] 更换邮箱身份验证通过: ${me.nickname} (${me.email})`);
    return sendJSON(res, 200, { ok: true, changeTicket, expiresIn: EMAIL_CHANGE_TTL / 1000, email: me.email });
  }

  // 管理员侧同名能力（后台「我的邮箱」换绑使用）
  if (method === 'POST' && pathname === '/api/admin/verify-current-email') {
    const body = await readBody(req, undefined, res);
    const me = requireAdmin(req);
    if (!me) return sendJSON(res, 401, { error: '请先登录后再操作' });
    const target = admins.find(a => a.id === body.adminId)
      || admins.find(a => String(a.username).trim() === String(body.username || '').trim())
      || admins.find(a => a.id === me.id);
    if (!target) return sendJSON(res, 400, { error: '管理员不存在' });
    if (target.id !== me.id && !me.isSuperAdmin && me.role !== 'superadmin' && me.role !== 'owner') {
      return sendJSON(res, 403, { error: '仅超级管理员可为他人换绑邮箱' });
    }
    if (!target.email) return sendJSON(res, 400, { error: '该管理员尚未绑定邮箱，无需身份验证' });
    const code = String(body.code || '').trim();
    if (!code) return sendJSON(res, 400, { error: '请输入当前邮箱收到的验证码' });
    const cv = verifyEmailCode(target.email, code, 'admin-bind-old');
    if (!cv.ok) return sendJSON(res, 400, { error: cv.error });
    consumeEmailCode(target.email);
    const changeTicket = issueEmailChangeTicket('admin', target.id, target.email);
    console.log(`[i] 更换管理员邮箱身份验证通过: ${target.username} (${target.email})`);
    return sendJSON(res, 200, { ok: true, changeTicket, expiresIn: EMAIL_CHANGE_TTL / 1000, email: target.email });
  }

  if (method === 'POST' && pathname === '/api/me/unbind-email') {
    const body = await readBody(req, undefined, res);
    const me = findUserByToken(body.token);
    if (!me) return sendJSON(res, 401, { error: '登录已失效，请重新登录' });
    if (isDisabled(me)) return sendJSON(res, 403, { error: '账号已被禁用，请联系管理员' });
    const email = String(body.email || me.email || '').trim().toLowerCase();
    const code = String(body.code || '').trim();
    if (!me.email) return sendJSON(res, 400, { error: '当前账号尚未绑定邮箱，无需解绑' });
    if (!email || email !== me.email) return sendJSON(res, 400, { error: '邮箱地址与当前绑定不一致' });
    if (!code && !String(body.changeTicket || '').trim()) return sendJSON(res, 400, { error: '请输入邮箱验证码（解绑也需验证）' });
    if (code) {
      const cv = verifyEmailCode(email, code, 'unbind');
      if (!cv.ok) return sendJSON(res, 400, { error: cv.error });
    } else {
      // 已通过「当前邮箱身份验证」（换绑流程第一步）时可直接解绑，无需重复收码
      const tv = verifyEmailChangeTicket(body.changeTicket, 'user', me.id, me.email);
      if (!tv.ok) return sendJSON(res, 400, { error: tv.error });
    }
    const oldEmail = me.email;
    me.email = '';
    me.emailVerified = false;
    // 清空订阅/消费通知（无邮箱无法投递）
    me.emailNotify = { balanceConsume: false, subscribeFreq: 'none' };
    consumeEmailCode(email);
    consumeEmailChangeTicket(body.changeTicket);
    saveUsers();
    broadcastAccountUpdated();
    notifyEmailSecurityChange(oldEmail, '', '');
    logOperation(me, 'unbind_email', { targetUser: { id: me.id, nickname: me.nickname }, context: `解绑邮箱：${maskEmail(oldEmail)}` });
    console.log(`[i] 账号解绑邮箱: ${me.nickname} (${oldEmail})`);
    return sendJSON(res, 200, { ok: true, user: publicUser(me) });
  }

  if (method === 'POST' && pathname === '/api/update-email-settings') {
    const body = await readBody(req, undefined, res);
    const user = findUserByToken(body.token);
    if (!user) return sendJSON(res, 401, { error: '登录已失效，请重新登录' });
    if (isDisabled(user)) return sendJSON(res, 403, { error: '账号已被禁用，请联系管理员' });
    if (!user.emailVerified) return sendJSON(res, 403, { error: '请先完成邮箱验证' });
    user.emailNotify = {
      balanceConsume: !!body.balanceConsume,
      subscribeFreq: ['none', 'weekly', 'monthly'].includes(body.subscribeFreq) ? body.subscribeFreq : 'none',
    };
    saveUsers();
    console.log(`[i] 更新邮箱通知设置: ${user.nickname}`);
    return sendJSON(res, 200, { ok: true, user: publicUser(user) });
  }


  // =========================================================================
  // 手机验证码（短信）接口 —— 与邮箱验证码链路完全对称
  // =========================================================================
  if (method === 'POST' && pathname === '/api/phone/send-code') {
    const body = await readBody(req, undefined, res);
    const purpose = String(body.purpose || 'register');
    if (!Object.prototype.hasOwnProperty.call(PHONE_CODE_PURPOSE, purpose)) return sendJSON(res, 400, { error: '不支持的验证码用途' });
    if (['register', 'login', 'reset'].includes(purpose) && !phoneAuthOn()) {
      return sendJSON(res, 403, { error: '手机验证码登录/注册/找回功能未开启' });
    }
    const phone = String(body.phone || '').trim();
    if (!isValidPhone(phone)) return sendJSON(res, 400, { error: '请输入正确的 11 位手机号' });
    // 选手账号相关用途
    if (purpose === 'register' && findUserByPhone(phone)) return sendJSON(res, 400, { error: '该手机号已注册，请直接登录' });
    if (purpose === 'reset' && !findUserByPhone(phone)) return sendJSON(res, 400, { error: '该手机号未注册，无法找回密码' });
    if (purpose === 'login' && !findUserByPhone(phone)) return sendJSON(res, 400, { error: '该手机号未注册，无法登录' });
    if (purpose === 'bind' || purpose === 'verify-for-email' || purpose === 'bind-old' || purpose === 'unbind') {
      const me = findUserByToken(body.token);
      if (!me) return sendJSON(res, 401, { error: '请先登录' });
      if (purpose === 'bind') {
        const other = findUserByPhone(phone);
        if (other && other.id !== me.id) return sendJSON(res, 400, { error: '该手机号已被其他账号绑定' });
      }
      if (purpose === 'bind-old') {
        if (!me.phone) return sendJSON(res, 400, { error: '当前账号尚未绑定手机号，无需身份验证' });
        if (me.phone !== phone) return sendJSON(res, 400, { error: '请填写当前账号已绑定的手机号' });
      }
      if (purpose === 'unbind') {
        if (!me.phone) return sendJSON(res, 400, { error: '当前账号尚未绑定手机号，无需解绑' });
        if (me.phone !== phone) return sendJSON(res, 400, { error: '请填写当前账号已绑定的手机号' });
      }
      if (purpose === 'verify-for-email') {
        // 互补：用「已绑定手机号」的验证码，作为更换邮箱的身份验证
        if (!me.phone) return sendJSON(res, 400, { error: '当前账号尚未绑定手机号，无法用手机号验证身份' });
        if (me.phone !== phone) return sendJSON(res, 400, { error: '请填写当前账号已绑定的手机号' });
      }
    }
    // 管理员「验证码登录」：登录前调用，因此不要求管理员 token，只校验该手机号确有对应管理员
    if (purpose === 'admin-login') {
      if (!isSmsReady()) return sendJSON(res, 400, { error: '短信验证码服务未就绪，暂无法用手机验证码登录：请先在「系统设置 → 📱 短信验证码服务」启用并配置' });
      const a = findAdminByPhone(phone);
      if (!a) return sendJSON(res, 400, { error: '该手机号未绑定管理员账号（可在登录后到「系统设置 → 管理员管理」绑定）' });
      if (a.disabled) return sendJSON(res, 403, { error: '该管理员账号已被禁用，请联系超级管理员' });
    }
    // 管理员相关用途（均为登录后操作）
    if (purpose.indexOf('admin-') === 0 && purpose !== 'admin-login') {
      const me = requireAdmin(req);
      if (!me) return sendJSON(res, 401, { error: '请先登录后再操作' });
      const target = admins.find(a => a.id === body.adminId)
        || admins.find(a => String(a.username).trim() === String(body.adminUsername || '').trim())
        || admins.find(a => a.id === me.id);
      if (!target) return sendJSON(res, 400, { error: '管理员不存在' });
      if (target.id !== me.id && !me.isSuperAdmin && me.role !== 'superadmin' && me.role !== 'owner') {
        return sendJSON(res, 403, { error: '仅超级管理员可为他人绑定/更换手机号' });
      }
      if (purpose === 'admin-bind') {
        const conflict = adminPhoneConflict(phone, target.id);
        if (conflict) return sendJSON(res, 400, { error: conflict });
        const dupUser = findUserByPhone(phone);
        if (dupUser) return sendJSON(res, 400, { error: '该手机号已被选手账号绑定，请更换' });
      }
      if (purpose === 'admin-verify-for-email' || purpose === 'admin-bind-old' || purpose === 'admin-unbind') {
        if (!target.phone) return sendJSON(res, 400, { error: '该管理员尚未绑定手机号，无需身份验证' });
        if (target.phone !== phone) return sendJSON(res, 400, { error: '请填写该管理员已绑定的手机号' });
      }
    }
    const r = await issuePhoneCode(phone, purpose);
    if (!r.ok) return sendJSON(res, 400, { error: r.error });
    return sendJSON(res, 200, { ok: true, mock: !!r.mock, masked: maskPhone(phone) });
  }

  // 模拟模式辅助：读取最近一次手机验证码（仅 provider=mock 可用，便于联调与自动化回归）
  if (method === 'POST' && pathname === '/api/phone/peek-code') {
    if (smsConfig().provider !== 'mock') return sendJSON(res, 403, { error: '仅「模拟模式(mock)」可读取验证码' });
    const phone = String((await readBody(req, undefined, res)).phone || '').trim();
    const out = smsOutbox.find(x => x.phone === phone && x.code);
    if (!out) return sendJSON(res, 404, { error: '无验证码' });
    const rec = phoneCodes.get(phone);
    return sendJSON(res, 200, { ok: true, code: out.code, purpose: rec ? rec.purpose : '', expires: rec ? rec.expires : 0, text: out.text });
  }

  // 手机验证码注册：与账号密码注册共用同一套规则（邮箱同样必填），保留旧接口作为兼容别名
  if (method === 'POST' && pathname === '/api/register-by-phone') {
    const body = await readBody(req, undefined, res);
    const r = await registerPlayerAccount(body);
    if (r.error) return sendJSON(res, 400, { error: r.error });
    logOperation(r.user, 'register_by_phone', { targetUser: { id: r.user.id, nickname: r.user.nickname }, context: `手机验证码注册（${maskPhone(r.user.phone)} · ${maskEmail(r.user.email)}）` });
    console.log(`[i] 手机验证码注册: ${r.user.nickname} (${maskPhone(r.user.phone)})`);
    return sendJSON(res, 200, { ok: true, token: r.user.token, user: publicUser(r.user) });
  }

  // 手机验证码快速登录
  if (method === 'POST' && pathname === '/api/login-phone-code') {
    if (!phoneAuthOn()) return sendJSON(res, 403, { error: '手机验证码登录未开启' });
    const body = await readBody(req, undefined, res);
    const phone = String(body.phone || '').trim();
    const code = String(body.code || '').trim();
    if (!isValidPhone(phone)) return sendJSON(res, 400, { error: '请输入正确的 11 位手机号' });
    const user = findUserByPhone(phone);
    if (!user) return sendJSON(res, 400, { error: '该手机号未注册' });
    if (isDisabled(user)) return sendJSON(res, 403, { error: '账号已被禁用，请联系管理员' });
    // 能收到短信即证明持有该手机号，故不再额外要求 phoneVerified（老账号也允许）
    const cv = verifyPhoneCode(phone, code, 'login');
    if (!cv.ok) return sendJSON(res, 400, { error: cv.error });
    user.token = genToken();
    user.lastLoginAt = new Date().toISOString();
    consumePhoneCode(phone);
    saveUsers();
    console.log(`[i] 手机验证码登录: ${user.nickname} (${maskPhone(phone)})`);
    return sendJSON(res, 200, { ok: true, token: user.token, user: publicUser(user) });
  }

  // 手机验证码重置密码
  if (method === 'POST' && pathname === '/api/reset-password-by-phone') {
    if (!phoneAuthOn()) return sendJSON(res, 403, { error: '手机验证码找回密码未开启' });
    const body = await readBody(req, undefined, res);
    const phone = String(body.phone || '').trim();
    const code = String(body.code || '').trim();
    const newPwd = String(body.newPassword || '');
    if (!isValidPhone(phone)) return sendJSON(res, 400, { error: '请输入正确的 11 位手机号' });
    const user = findUserByPhone(phone);
    if (!user) return sendJSON(res, 400, { error: '该手机号未注册' });
    const cv = verifyPhoneCode(phone, code, 'reset');
    if (!cv.ok) return sendJSON(res, 400, { error: cv.error });
    if (newPwd.length < 6) return sendJSON(res, 400, { error: '新密码至少 6 位' });
    user.passwordHash = hashPassword(newPwd);
    user.token = null; // 令所有旧登录会话失效
    consumePhoneCode(phone);
    saveUsers();
    console.log(`[i] 手机验证码重置密码: ${user.nickname} (${maskPhone(phone)})`);
    return sendJSON(res, 200, { ok: true });
  }

  // ===== 充值（框架版）：开关在「系统设置 → 💰 充值 / 支付」，未开启时入口隐藏且这里直接拒绝 =====
  if (method === 'POST' && pathname === '/api/recharge/create') {
    const body = await readBody(req, undefined, res);
    const me = findUserByToken(body && body.token);
    if (!me) return sendJSON(res, 401, { error: '请先登录' });
    if (isDisabled(me)) return sendJSON(res, 403, { error: '账号已被禁用' });
    if (!rechargeOn()) return sendJSON(res, 403, { error: '充值功能未开启' });
    const cfg = rechargeCfg();
    const channel = body.channel === 'wechat' || body.channel === 'alipay' ? body.channel : '';
    if (!channel) return sendJSON(res, 400, { error: '请选择支付方式（微信 / 支付宝）' });
    const amount = Math.round(parseFloat(body.amount) * 100) / 100;
    if (!(amount >= cfg.minAmount) || !(amount <= cfg.maxAmount)) {
      return sendJSON(res, 400, { error: `充值金额需在 ¥${cfg.minAmount} ~ ¥${cfg.maxAmount} 之间` });
    }
    const _storeId = String(body.storeId || MAIN_STORE_ID);
    if (!isActiveStore(_storeId)) return sendJSON(res, 400, { error: '所选门店不存在或已停用' });
    const order = {
      id: genId('ro'),
      userId: me.id, memberNo: me.memberNo, nickname: me.nickname,
      amount, channel, status: 'pending',
      storeId: _storeId, // 充值归属门店（分店财务独立）
      // 当前为模拟流程（mode: mock）；对接微信/支付宝接口后改为对应 provider，回调验签后置为 paid
      mode: 'mock', provider: 'mock',
      createdAt: new Date().toISOString(), paidAt: null,
    };
    rechargeOrders().unshift(order);
    saveRechargeOrders();
    logOperation(me, 'recharge_create', { targetUser: { id: me.id, nickname: me.nickname }, context: `发起充值 ¥${amount}（${channel === 'wechat' ? '微信' : '支付宝'} · 模拟流程 · 订单 ${order.id}）`, meta: { orderId: order.id, channel, amount, mode: order.mode || 'mock', status: order.status } });
    console.log(`[i] 充值下单: ${me.nickname} ¥${amount} (${channel} · 模拟 · ${order.id})`);
    return sendJSON(res, 200, {
      ok: true, order,
      pay: { mode: 'mock', payText: '模拟支付流程：点击「模拟支付成功」即到账；对接微信/支付宝接口后此处将返回真实收银台参数。' },
    });
  }
  // 我的充值记录（多门店：可按 storeId 过滤，balance 返回该门店余额）
  if (method === 'GET' && pathname === '/api/recharge/orders') {
    const me = findUserByToken(url.searchParams.get('token'));
    if (!me) return sendJSON(res, 401, { error: '请先登录' });
    const q = (url.searchParams.get('storeId') || '').trim();
    let mine = rechargeOrders().filter(o => o.userId === me.id);
    if (q) mine = mine.filter(o => (o.storeId || MAIN_STORE_ID) === q);
    const _sid = q || MAIN_STORE_ID;
    return sendJSON(res, 200, {
      ok: true, orders: mine.slice(0, 50),
      balance: getStoreBalance(me, _sid),
      storeId: _sid, storeName: storeNameById(_sid),
    });
  }
  // 模拟支付成功（仅模拟流程可用；对接真实支付后由回调验签替代）
  if (method === 'POST' && pathname === '/api/recharge/mock-confirm') {
    const body = await readBody(req, undefined, res);
    const me = findUserByToken(body && body.token);
    if (!me) return sendJSON(res, 401, { error: '请先登录' });
    const order = rechargeOrders().find(o => o.id === String(body.orderId || '') && o.userId === me.id);
    if (!order) return sendJSON(res, 404, { error: '订单不存在' });
    if (order.status !== 'pending') return sendJSON(res, 400, { error: '订单状态已变更' });
    if (order.mode !== 'mock') return sendJSON(res, 400, { error: '该订单需通过支付渠道回调确认' });
    order.status = 'paid';
    order.paidAt = new Date().toISOString();
    rechargeCredit(order, null);
    saveRechargeOrders();
    return sendJSON(res, 200, { ok: true, order, balance: getStoreBalance(me, order.storeId || MAIN_STORE_ID), user: publicUser(me) });
  }
  // 取消未支付订单
  if (method === 'POST' && pathname === '/api/recharge/cancel') {
    const body = await readBody(req, undefined, res);
    const me = findUserByToken(body && body.token);
    if (!me) return sendJSON(res, 401, { error: '请先登录' });
    const order = rechargeOrders().find(o => o.id === String(body.orderId || '') && o.userId === me.id);
    if (!order) return sendJSON(res, 404, { error: '订单不存在' });
    if (order.status !== 'pending') return sendJSON(res, 400, { error: '订单状态已变更' });
    order.status = 'cancelled';
    saveRechargeOrders();
    logOperation(me, 'recharge_cancel', { targetUser: { id: me.id, nickname: me.nickname }, context: `取消充值订单 ${order.id}（¥${order.amount}）`, meta: { orderId: order.id, amount: order.amount, channel: order.channel || '' } });
    return sendJSON(res, 200, { ok: true, order });
  }
  // 管理端：充值配置（超管）
  if (method === 'GET' && pathname === '/api/admin/recharge-config') {
    const me = requireAdmin(req);
    if (!(me && (me.isSuperAdmin || me.role === 'superadmin' || me.role === 'owner'))) return sendJSON(res, 403, { error: '仅超级管理员可执行该操作' });
    return sendJSON(res, 200, { ok: true, templates: PAY_CHANNEL_TEMPLATES, config: rechargeCfg() });
  }
  if (method === 'POST' && pathname === '/api/admin/recharge-config') {
    const body = await readBody(req, undefined, res);
    const me = requireAdmin(req);
    if (!(me && (me.isSuperAdmin || me.role === 'superadmin' || me.role === 'owner'))) return sendJSON(res, 403, { error: '仅超级管理员可执行该操作' });
    // 功能开关门禁：充值 / 支付「已开启」后，关闭或修改参数都需超管二次身份验证；仅「关闭 → 开启」免验证
    if (toggleNeedsTicket(!!(serverConfig.recharge && serverConfig.recharge.enabled), body)) {
      const g = gateSuperTicket(req, me, body);
      if (!g.ok) return sendJSON(res, 403, { ok: false, needSuperAuth: true, error: g.error });
    }
    const c = serverConfig.recharge || {};
    const prev = c.channels || {};
    c.enabled = !!body.enabled;
    c.minAmount = Math.max(1, parseFloat(body.minAmount) || 1);
    c.maxAmount = Math.min(100000, parseFloat(body.maxAmount) || 20000);
    const incoming = (body.channels && typeof body.channels === 'object') ? body.channels : {};
    const nextCh = {};
    for (const t of PAY_CHANNEL_TEMPLATES) {
      const p = incoming[t.key] || {};
      const src = prev[t.key] || {};
      const fields = {};
      for (const f of t.fields) {
        const v = p[f.key];
        fields[f.key] = (f.secret && (v === undefined || String(v) === '')) ? String(src[f.key] || '') : String(v === undefined || v === null ? '' : v).trim();
      }
      nextCh[t.key] = { enabled: !!p.enabled, fields };
    }
    c.channels = nextCh;
    serverConfig.recharge = c;
    saveJSON(CONFIG_FILE, serverConfig);
    logOperation(me, 'recharge_config', { context: `更新充值配置（${c.enabled ? '开启' : '关闭'}）` });
    return sendJSON(res, 200, { ok: true, config: rechargeCfg() });
  }
  // 管理端：全部充值订单 + 手动确认到账（模拟/线下收款兜底）
  if (method === 'GET' && pathname === '/api/admin/recharge-orders') {
    const me = requireAdmin(req);
    if (!(me && (me.isSuperAdmin || me.role === 'superadmin' || me.role === 'owner'))) return sendJSON(res, 403, { error: '仅超级管理员可执行该操作' });
    const orders = rechargeOrders().slice(0, 200).map(o => ({
      ...o, phone: maskPhone(o.phone || (users.find(u => u.id === o.userId) || {}).phone || ''),
    }));
    return sendJSON(res, 200, { ok: true, orders });
  }
  if (method === 'POST' && pathname === '/api/admin/recharge-confirm') {
    const body = await readBody(req, undefined, res);
    const me = requireAdmin(req);
    if (!(me && (me.isSuperAdmin || me.role === 'superadmin' || me.role === 'owner'))) return sendJSON(res, 403, { error: '仅超级管理员可执行该操作' });
    const order = rechargeOrders().find(o => o.id === String((body && body.orderId) || ''));
    if (!order) return sendJSON(res, 404, { error: '订单不存在' });
    if (order.status !== 'pending') return sendJSON(res, 400, { error: '订单状态已变更' });
    order.status = 'paid';
    order.paidAt = new Date().toISOString();
    if (order.mode !== 'mock') order.mode = 'manual';
    rechargeCredit(order, me);
    saveRechargeOrders();
    // 大额充值确认实时告警超管（阈值可配，默认 ≥ 1000 元；开关关闭则不发送）
    const amount = Math.floor(Number(order.amount || 0));
    if (amount >= largeOpCfg().rechargeAmount) {
      const who = order.nickname || (order.userId ? (users.find(u => u.id === order.userId) || {}).nickname : '') || '未知会员';
      notifySuperAdminsLargeOp('大额充值确认', [
        `会员：${who}`,
        `充值金额：¥${amount}`,
        `订单号：${order.id}`,
      ], (me && me.username) || '系统').catch(() => {});
    }
    return sendJSON(res, 200, { ok: true, order });
  }

  // 大额操作告警「开关 + 阈值」配置（超管）：开启免验证；关闭或修改阈值需超管二次身份验证
  if (method === 'GET' && pathname === '/api/admin/large-op-alert-config') {
    const me = requireAdmin(req);
    if (!me) return sendJSON(res, 401, { error: '请先登录管理后台' });
    if (!(me.isSuperAdmin || me.role === 'superadmin' || me.role === 'owner')) return sendJSON(res, 403, { error: '仅超级管理员可查看大额告警配置' });
    return sendJSON(res, 200, { ok: true, config: largeOpCfg(), defaults: { rechargeAmount: LARGE_RECHARGE_THRESHOLD, ticketCount: LARGE_TICKET_THRESHOLD } });
  }
  if (method === 'POST' && pathname === '/api/admin/large-op-alert-config') {
    const body = await readBody(req, undefined, res);
    const me = requireAdmin(req);
    if (!me) return sendJSON(res, 401, { error: '请先登录管理后台' });
    if (!(me.isSuperAdmin || me.role === 'superadmin' || me.role === 'owner')) return sendJSON(res, 403, { error: '仅超级管理员可配置大额告警' });
    // 功能开关门禁：已开启后关闭 / 改阈值都需超管二次身份验证；仅「关闭 → 开启」免验证
    if (toggleNeedsTicket(largeOpCfg().enabled, body)) {
      const g = gateSuperTicket(req, me, body);
      if (!g.ok) return sendJSON(res, 403, { ok: false, needSuperAuth: true, error: g.error });
    }
    const ra = Math.floor(Number(body.rechargeAmount));
    const tc = Math.floor(Number(body.ticketCount));
    serverConfig.largeOpAlert = {
      enabled: !!body.enabled,
      rechargeAmount: (Number.isFinite(ra) && ra > 0) ? ra : LARGE_RECHARGE_THRESHOLD,
      ticketCount: (Number.isFinite(tc) && tc > 0) ? tc : LARGE_TICKET_THRESHOLD,
    };
    saveJSON(CONFIG_FILE, serverConfig);
    logOperation(me, 'large_op_alert_config', { context: `更新大额操作告警（${serverConfig.largeOpAlert.enabled ? '开启' : '关闭'}，阈值 充值≥¥${serverConfig.largeOpAlert.rechargeAmount} / 票券≥${serverConfig.largeOpAlert.ticketCount} 张）` });
    return sendJSON(res, 200, { ok: true, config: largeOpCfg() });
  }

  // 本地会员（store 端）大额操作上报：管理端在前端执行大额充值 / 发门票后调用，
  // 由服务端统一按「开关 + 阈值」判定并向超管实时告警。body: { type:'recharge'|'ticket'|'monthly'|'champion', amount, count, target, note }
  if (method === 'POST' && pathname === '/api/admin/large-op-alert') {
    const body = await readBody(req, undefined, res);
    const me = requireAdmin(req);
    if (!me) return sendJSON(res, 401, { error: '请先登录管理后台' });
    const cfg = largeOpCfg();
    if (!cfg.enabled) return sendJSON(res, 200, { ok: true, alerted: false, disabled: true, reason: '大额操作告警已关闭' });
    const type = String(body.type || 'recharge');
    const amount = Math.floor(Number(body.amount || 0));
    const count = Math.floor(Number(body.count || 0));
    let fire = false, title = '', lines = [];
    if (type === 'recharge') {
      if (amount >= cfg.rechargeAmount) {
        fire = true; title = '大额充值（本地会员）';
        lines = [`会员：${body.target || '未知'}`, `充值金额：¥${amount}`, `备注：${body.note || '无'}`];
      }
    } else {
      const label = type === 'monthly' ? '月票' : (type === 'champion' ? '冠军卡' : '门票');
      if (count >= cfg.ticketCount) {
        fire = true; title = `大额发放${label}（本地会员）`;
        lines = [`会员：${body.target || '未知'}`, `发放内容：${count} 张${label}`, `备注：${body.note || '无'}`];
      }
    }
    if (!fire) return sendJSON(res, 200, { ok: true, alerted: false, reason: '未达大额阈值' });
    const r = await notifySuperAdminsLargeOp(title, lines, (me && me.username) || '系统');
    return sendJSON(res, 200, { ok: true, alerted: true, ...r });
  }

  // 换绑第一步（通用）：验证「当前已绑定渠道」的身份 → 签发一次性票据
  // target = 要更换的字段（email | phone）；via = 用哪个已绑定渠道验证身份（默认 target，可按互补规则回退）
  if (method === 'POST' && pathname === '/api/me/verify-identity') {
    const body = await readBody(req, undefined, res);
    const me = findUserByToken(body.token);
    if (!me) return sendJSON(res, 401, { error: '登录已失效，请重新登录' });
    if (isDisabled(me)) return sendJSON(res, 403, { error: '账号已被禁用，请联系管理员' });
    const target = body.target === 'phone' ? 'phone' : 'email';
    const cur = target === 'phone' ? (me.phone || '') : (me.email || '');
    let via = body.via === 'phone' ? 'phone' : (body.via === 'email' ? 'email' : target);
    // 互补：指定渠道未绑定（或未指定时 target 未绑定）→ 回退到另一个已绑定渠道
    if (via !== target && !(via === 'phone' ? me.phone : me.email)) {
      return sendJSON(res, 400, { error: `当前账号尚未绑定${channelLabel(via)}，无法用${channelLabel(via)}验证身份` });
    }
    if (!via || (via === target && !cur)) {
      const other = target === 'phone' ? (me.email || '') : (me.phone || '');
      if (!other) return sendJSON(res, 400, { error: '当前账号尚未绑定邮箱与手机号，无需身份验证' });
      via = target === 'phone' ? 'email' : 'phone';
    }
    const bound = via === 'phone' ? (me.phone || '') : (me.email || '');
    if (!bound) return sendJSON(res, 400, { error: `当前账号尚未绑定${channelLabel(via)}，无法验证身份` });
    const code = String(body.code || '').trim();
    if (!code) return sendJSON(res, 400, { error: `请输入${channelLabel(via)}收到的验证码` });
    const purpose = via === target ? 'bind-old' : (via === 'phone' ? 'verify-for-email' : 'verify-for-phone');
    const cv = verifyChannelCode(via, bound, code, purpose);
    if (!cv.ok) return sendJSON(res, 400, { error: cv.error });
    consumeChannelCode(via, bound);
    const changeTicket = issueChangeTicket('user', me.id, target, cur, via);
    console.log(`[i] 换绑身份验证通过: ${me.nickname}（用${channelLabel(via)}验证，准备更换${channelLabel(target)}）`);
    return sendJSON(res, 200, {
      ok: true, changeTicket, expiresIn: IDENTITY_TICKET_TTL / 1000,
      target, via, boundMasked: maskedOf(via, me),
      current: { email: maskEmail(me.email), phone: maskPhone(me.phone) },
    });
  }

  // 绑定 / 更换手机号（两步验证；与邮箱流程一致，且可用「已绑定邮箱」做身份验证）
  if (method === 'POST' && pathname === '/api/me/bind-phone') {
    const body = await readBody(req, undefined, res);
    const me = findUserByToken(body.token);
    if (!me) return sendJSON(res, 401, { error: '登录已失效，请重新登录' });
    if (isDisabled(me)) return sendJSON(res, 403, { error: '账号已被禁用，请联系管理员' });
    const phone = String(body.phone || '').trim();
    if (!phone) return sendJSON(res, 400, { error: '请填写新手机号（解绑请用 /api/me/unbind-phone）' });
    if (!isValidPhone(phone)) return sendJSON(res, 400, { error: '请输入正确的 11 位手机号' });
    const code = String(body.code || '').trim();
    if (!code) return sendJSON(res, 400, { error: '请输入手机验证码' });
    const cv = verifyPhoneCode(phone, code, 'bind');
    if (!cv.ok) return sendJSON(res, 400, { error: cv.error });
    // 换绑（当前已有手机号）必须先完成身份验证（当前手机号 或 已绑定邮箱）拿到票
    const replacing = !!me.phone;
    if (replacing) {
      const tv = verifyChangeTicket(body.changeTicket, 'user', me.id, 'phone', me.phone);
      if (!tv.ok) return sendJSON(res, 400, { error: tv.error });
    }
    const other = findUserByPhone(phone);
    if (other && other.id !== me.id) return sendJSON(res, 400, { error: '该手机号已被其他账号绑定' });
    const oldPhone = me.phone || '';
    me.phone = phone;
    me.phoneVerified = true;
    consumePhoneCode(phone);
    if (replacing) consumeChangeTicket(body.changeTicket);
    saveUsers();
    broadcastAccountUpdated();
    // 安全提醒：短信通知原手机号 + 邮件通知已绑定邮箱（各端失败互不影响）
    if (replacing && oldPhone) notifyPhoneSecurityChange(oldPhone, phone, me);
    notifySecurityByEmail(me, `账号手机号变更通知`,
      `您的账号手机号刚刚已由 ${maskPhone(oldPhone)} 更换为 ${maskPhone(phone)}。如非本人操作，请立即联系俱乐部管理员。`);
    logOperation(me, 'bind_phone', { targetUser: { id: me.id, nickname: me.nickname }, context: `${replacing ? '更换' : '绑定'}手机号：${oldPhone ? maskPhone(oldPhone) + ' → ' : ''}${maskPhone(phone)}` });
    console.log(`[i] 账号绑定手机号: ${me.nickname} (${oldPhone ? maskPhone(oldPhone) + ' → ' : ''}${maskPhone(phone)})`);
    return sendJSON(res, 200, { ok: true, user: publicUser(me) });
  }

  // 解绑手机号（需验证码或身份票据；且不允许把手机号与邮箱同时清空）
  if (method === 'POST' && pathname === '/api/me/unbind-phone') {
    const body = await readBody(req, undefined, res);
    const me = findUserByToken(body.token);
    if (!me) return sendJSON(res, 401, { error: '登录已失效，请重新登录' });
    if (isDisabled(me)) return sendJSON(res, 403, { error: '账号已被禁用，请联系管理员' });
    if (!me.phone) return sendJSON(res, 400, { error: '当前账号尚未绑定手机号，无需解绑' });
    // 互补安全底线：解绑后账号必须仍保留至少一种验证方式
    if (!me.email) return sendJSON(res, 400, { error: '解绑手机号后账号将没有任何验证方式，请先绑定邮箱再解绑' });
    const phone = String(body.phone || me.phone || '').trim();
    if (phone !== me.phone) return sendJSON(res, 400, { error: '手机号与当前绑定不一致' });
    const code = String(body.code || '').trim();
    const ticket = String(body.changeTicket || '').trim();
    if (!code && !ticket) return sendJSON(res, 400, { error: '请输入手机验证码（解绑也需验证）' });
    if (code) {
      const cv = verifyPhoneCode(phone, code, 'unbind');
      if (!cv.ok) return sendJSON(res, 400, { error: cv.error });
    } else {
      const tv = verifyChangeTicket(ticket, 'user', me.id, 'phone', me.phone);
      if (!tv.ok) return sendJSON(res, 400, { error: tv.error });
    }
    const oldPhone = me.phone;
    me.phone = '';
    me.phoneVerified = false;
    consumePhoneCode(phone);
    consumeChangeTicket(ticket);
    saveUsers();
    broadcastAccountUpdated();
    notifyPhoneSecurityChange(oldPhone, '', me);
    notifySecurityByEmail(me, `账号手机号解绑通知`,
      `您的账号手机号（${maskPhone(oldPhone)}）刚刚已被解绑。如非本人操作，请立即联系俱乐部管理员。`);
    logOperation(me, 'unbind_phone', { targetUser: { id: me.id, nickname: me.nickname }, context: `解绑手机号：${maskPhone(oldPhone)}` });
    console.log(`[i] 账号解绑手机号: ${me.nickname} (${maskPhone(oldPhone)})`);
    return sendJSON(res, 200, { ok: true, user: publicUser(me) });
  }
  if (method === 'POST' && pathname === '/api/login') {
    const body = await readBody(req, undefined, res);
    const user = findUserByAccount(body.account);
    if (!user || !verifyPassword(body.password, user.passwordHash)) {
      return sendJSON(res, 401, { error: '账号或密码错误' });
    }
    if (isDisabled(user)) {
      return sendJSON(res, 403, { error: '账号已被禁用，请联系管理员' });
    }
    user.token = genToken();
    user.lastLoginAt = new Date().toISOString();
    saveUsers();
    return sendJSON(res, 200, { ok: true, token: user.token, user: publicUser(user) });
  }

  if (method === 'GET' && pathname === '/api/me') {
    const user = findUserByToken(url.searchParams.get('token'));
    if (!user) return sendJSON(res, 401, { error: '登录已失效，请重新登录' });
    if (isDisabled(user)) return sendJSON(res, 403, { error: '账号已被禁用，请联系管理员' });
    return sendJSON(res, 200, { ok: true, user: publicUser(user) });
  }

  // 我的战绩：?season=<id> 只看该赛季；__all__/非法 → 默认赛季。返回明细 + 赛季/累计双口径统计 + 赛季列表，口径与排行榜/档案一致
  if (method === 'GET' && pathname === '/api/me/history') {
    const user = findUserByToken(url.searchParams.get('token'));
    if (!user) return sendJSON(res, 401, { error: '登录已失效，请重新登录' });
    if (isDisabled(user)) return sendJSON(res, 403, { error: '账号已被禁用，请联系管理员' });
    const seasons = serverConfig.seasons || [];
    const defSeason = serverConfig.defaultSeasonId || '';
    const v = memberPointsView(user);
    const want = String(url.searchParams.get('season') || '');
    const seasonId = want === '__all__' ? '__all__'
      : (want && seasons.some(s => s.id === want) ? want : (v.seasonId || ''));
    const all = user.history || [];
    const filtered = (!seasonId || seasonId === '__all__')
      ? all
      : all.filter(h => historySeasonId(h, seasons, defSeason) === seasonId);
    // 历史战绩补全赛事标签 / 特点：早期结算的记录可能没有 tags；用当前赛事镜像按 id/名称回填，
    // 保证战绩卡片始终能展示「赛事标签」（幂等，回填后随账号数据持久化）。
    (() => {
      const byId = new Map((tournaments || []).map(x => [x.id, x]));
      const byName = new Map((tournaments || []).map(x => [String(x.name || '').trim(), x]));
      for (const h of filtered) {
        if (!h) continue;
        const mt = (h.tournamentId && byId.get(h.tournamentId)) || byName.get(String(h.tournamentName || '').trim());
        if (!mt) continue;
        if ((!Array.isArray(h.tags) || !h.tags.length) && Array.isArray(mt.tags) && mt.tags.length) h.tags = mt.tags.slice();
        if (!h.features && mt.features) h.features = mt.features;
      }
    })();
    const sObj = seasons.find(s => s.id === seasonId) || null;
    // 明细已由本接口单独返回，故 user 里去掉 history，避免同一份战绩下发两次
    const slimUser = publicUser(user);
    delete slimUser.history;
    return sendJSON(res, 200, {
      ok: true,
      user: slimUser,
      seasonId: seasonId || '',
      seasonName: (sObj && sObj.name) || '',
      seasons: seasons.map(s => ({ id: s.id, name: s.name, startAt: s.startAt, endAt: s.endAt, archived: !!s.archived })),
      defaultSeasonId: defSeason,
      stats: {
        season: Object.assign({}, seasonStatsOf(user, seasonId), { name: (sObj && sObj.name) || '' }),
        lifetime: statsOf(all),
      },
      total: all.length,
      count: filtered.length,
      history: filtered,
    });
  }

  if (method === 'POST' && pathname === '/api/change-password') {
    const body = await readBody(req, undefined, res);
    const user = findUserByToken(body.token);
    if (!user) return sendJSON(res, 401, { error: '登录已失效，请重新登录' });
    if (isDisabled(user)) return sendJSON(res, 403, { error: '账号已被禁用，请联系管理员' });
    const oldPwd = String(body.oldPassword || '');
    const newPwd = String(body.newPassword || '');
    if (!verifyPassword(oldPwd, user.passwordHash)) return sendJSON(res, 400, { error: '当前密码不正确' });
    if (newPwd.length < 6) return sendJSON(res, 400, { error: '新密码至少 6 位' });
    if (newPwd === oldPwd) return sendJSON(res, 400, { error: '新密码不能与当前密码相同' });
    user.passwordHash = hashPassword(newPwd);
    user.token = null; // 强制重新登录
    saveUsers();
    console.log(`[i] 用户修改密码: ${user.nickname}`);
    return sendJSON(res, 200, { ok: true });
  }

  // 用户修改昵称和头像
  if (method === 'POST' && pathname === '/api/update-profile') {
    const body = await readBody(req, undefined, res);
    const user = findUserByToken(body.token);
    if (!user) return sendJSON(res, 401, { error: '登录已失效' });
    if (isDisabled(user)) return sendJSON(res, 403, { error: '账号已被禁用' });
    const nickname = String(body.nickname || '').trim();
    const avatar = String(body.avatar || '').trim();
    if (nickname && nickname.length > 20) return sendJSON(res, 400, { error: '昵称不能超过 20 个字符' });
    if (nickname) user.nickname = nickname;
    if (avatar) {
      // 白名单：仅允许常见图片格式的 base64 dataURL，杜绝引号/onerror 等注入
      if (/^data:image\/(png|jpe?g|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(avatar)) {
        if (avatar.length > 200 * 1024) return sendJSON(res, 400, { error: '头像图片过大，请压缩后再上传（≤200KB）' });
        user.avatar = avatar;
      } else if (avatar.length <= 20 && !avatar.includes('"') && !avatar.includes('<') && !avatar.includes('>')) {
        user.avatar = avatar;
      } else {
        return sendJSON(res, 400, { error: '头像格式不正确' });
      }
    }
    saveUsers();
    // 同步新昵称/头像到该用户参与过的所有比赛：
    //  · 进行中比赛：实时广播（大屏头像/昵称不延迟）；
    //  · 已结束比赛：同步历史快照 standings + 镜像 players 并落盘（查看历史战绩/比赛详情即显示最新资料）。
    let mirrorChanged = false;
    let histChanged = false;
    for (const t of tournaments) {
      let changed = false;
      for (const p of (t.players || [])) {
        if (p.memberId === user.id) {
          if (nickname) p.name = nickname;
          if (avatar) p.avatar = user.avatar;
          changed = true;
        }
      }
      if (!changed) continue;
      mirrorChanged = true;
      const snap = tournamentHistory[t.id];
      if (snap && Array.isArray(snap.standings)) {
        for (const s of snap.standings) {
          if (s.memberId === user.id) {
            if (nickname) s.name = nickname;
            if (avatar) s.avatar = user.avatar;
            histChanged = true;
          }
        }
      }
      if (t.status !== 'finished') rebroadcastTournament(t); // 进行中比赛实时推送；已结束无需广播
    }
    if (mirrorChanged) saveJSON(TOURNAMENTS_FILE, tournaments);
    if (histChanged) saveJSON(TOURNAMENT_HISTORY_FILE, tournamentHistory);
    broadcastAccountUpdated();
    return sendJSON(res, 200, { ok: true, user: publicUser(user) });
  }

  // 段位说明（供选手端/管理端展示段位体系与积分区间）
  if (method === 'GET' && pathname === '/api/tiers') {
    return sendJSON(res, 200, { ok: true, tiers: TIERS });
  }
  // 榜单说明（段位说明）：按榜单返回各自的口径说明与段位/称号表
  // ?board=points（缺省）|<scoreTypeId>|winrate|cashes|participations
  if (method === 'GET' && pathname === '/api/tier-guide') {
    const rawBoard = String(url.searchParams.get('board') || '').trim();
    const metricKey = RANK_METRIC_BOARDS[rawBoard] ? rawBoard : null;
    const isMasterBoard = (!metricKey && rawBoard === MASTER_BOARD_ID);
    // 自定义榜单（按赛事组合）：说明 / 段位沿用默认阶梯，但榜名与图标取该榜配置
    const cbBoard = (!metricKey && !isMasterBoard && /^cb_[0-9a-z_]+$/i.test(rawBoard)) ? customBoardById(rawBoard) : null;
    const st = (!metricKey && !isMasterBoard && !cbBoard && rawBoard && rawBoard !== 'points') ? scoreTypeById(rawBoard, { includeArchived: true }) : null;
    const boardId = metricKey || (cbBoard ? cbBoard.id : (st ? st.id : (isMasterBoard ? MASTER_BOARD_ID : 'points')));
    const guide = boardGuideOf(boardId);
    const boardName = boardId === 'points' ? '积分'
      : (metricKey ? RANK_METRIC_BOARDS[metricKey].name
        : (cbBoard ? cbBoard.name : (isMasterBoard ? MASTER_BOARD_NAME : (st ? st.name : '积分'))));
    const boardIcon = metricKey ? RANK_METRIC_BOARDS[metricKey].icon
      : (cbBoard ? cbBoard.icon : (isMasterBoard ? MASTER_BOARD_ICON : (st ? st.icon : '⭐')));
    return sendJSON(res, 200, {
      ok: true,
      board: boardId, boardName, boardIcon,
      boardUnit: cbBoard ? '分' : (RANK_BOARD_UNITS[boardId] || '分'),
      intro: guide.intro,
      tiers: guide.tiers,              // 本榜自己的称号 / 门槛阶梯
      tiersAreRanking: !!guide.tiersAreRanking,
      source: guide.source,
      boardTierBasis: boardId === 'winrate' ? '胜率（冠军场次 ÷ 参赛场次）'
        : boardId === 'cashes' ? '进圈次数'
        : boardId === 'participations' ? '参赛场次'
        : boardId === MASTER_BOARD_ID ? '大师赛积分（仅统计大师赛场次）'
        : '榜内积分',
      // 账户段位（积分榜口径）恒存在，供对照展示
      accountTiers: TIERS,
    });
  }

  // 积分排行榜（含选手画像：手机/余额/资产余量 + 冠亚季军分布）
  // 选手战绩排行（比赛结算后的最终结果聚合，数据权威来源=服务器 history + 结算快照；剩余资产实时同步）
  if (method === 'GET' && pathname === '/api/rankings') {
    // 短缓存命中：高并发下共享同一份序列化/压缩结果（2 秒内数据足够新）
    const _ck = pathname + (url.search || '');
    const _hit = respCacheGet(_ck);
    if (_hit) return sendJSONCached(res, _hit.plain, _hit.gz);
    // 累计 Rebuy / Addon：优先读账号 history 自带字段（r62 起结算持久化）；旧记录无字段时由结算快照兜底
    const snapRebuy = new Map(); // uid -> { rebuy, addon }
    Object.keys(tournamentHistory).forEach(tid => {
      const snap = tournamentHistory[tid];
      if (!snap || !Array.isArray(snap.standings)) return;
      snap.standings.forEach(s => {
        if (!s || !s.memberId) return;
        const cur = snapRebuy.get(s.memberId) || { rebuy: 0, addon: 0 };
        cur.rebuy += s.rebuyCount || 0;
        cur.addon += s.addonCount || 0;
        snapRebuy.set(s.memberId, cur);
      });
    });
    const historyRebuy = (u) => {
      const hs = u.history || [];
      const hasField = hs.some(h => typeof h.rebuyCount === 'number');
      if (!hasField) return null;
      return {
        rebuy: hs.reduce((s, h) => s + (h.rebuyCount || 0), 0),
        addon: hs.reduce((s, h) => s + (h.addonCount || 0), 0),
      };
    };

    const _seasons = serverConfig.seasons || [];
    const _defSeason = serverConfig.defaultSeasonId || '';

    const allUsers = users.filter(u => !u.disabled);
    // 榜单切换（三条互不干扰的维度，均只换「排序口径 + 展示值」，不改动任何数据/资产/段位）：
    //   ?board=points（缺省）        → 内置积分榜
    //   ?board=<scoreTypeId>        → 自定义积分独立榜单（大师积分等）
    //   ?board=winrate|cashes|participations → 胜率 / 进圈 / 参赛 维度榜
    const rawBoard = String(url.searchParams.get('board') || '').trim();
    const metricKey = RANK_METRIC_BOARDS[rawBoard] ? rawBoard : null;
    const isMasterBoard = (!metricKey && rawBoard === MASTER_BOARD_ID);
    // 自定义榜单（管理员勾选赛事组合）：cb_ 前缀；与内置/维度/积分类型榜互斥
    const customBoard = (!metricKey && !isMasterBoard && /^cb_[0-9a-z_]+$/i.test(rawBoard)) ? customBoardById(rawBoard) : null;
    const boardType = (!metricKey && !isMasterBoard && !customBoard && rawBoard && rawBoard !== 'points') ? scoreTypeById(rawBoard, { includeArchived: true }) : null;
    const boardId = metricKey || (customBoard ? customBoard.id : (boardType ? boardType.id : (isMasterBoard ? MASTER_BOARD_ID : 'points')));
    const boardName = metricKey ? RANK_METRIC_BOARDS[metricKey].name
      : customBoard ? customBoard.name
      : (boardType ? boardType.name : (isMasterBoard ? MASTER_BOARD_NAME : '积分'));
    const boardIcon = metricKey ? RANK_METRIC_BOARDS[metricKey].icon
      : customBoard ? customBoard.icon
      : (boardType ? boardType.icon : (isMasterBoard ? MASTER_BOARD_ICON : '⭐'));
    const boardUnit = customBoard ? '分' : (RANK_BOARD_UNITS[boardId] || '分');

    // 赛季过滤：?season=<id> 只看该赛季；**缺省 = 该榜单自己配置的默认赛季**（未配置则回退全局最新赛季）；
    // ?season=__all__ = 终身累计。每个榜单可独立设赛季，互不影响。
    const rawSeason = url.searchParams.get('season');
    const boardDefault = boardDefaultSeason(boardId);
    let seasonParam = (rawSeason === null || rawSeason === '') ? boardDefault : rawSeason;
    if (!seasonParam) seasonParam = '__all__';
    const filterBySeason = seasonParam !== '__all__';

    // 大师赛榜计分口径：优先系统「大师分」列；兼容名字含「大师」的历史自定义积分列
    const __masterScoreCtx = isMasterBoard ? {
      id: MASTER_SCORE_TYPE_ID,
      fallbackIds: (scoreTypesList({ includeArchived: true }) || [])
        .filter(t => /大师/.test(String(t.name || ''))).map(t => t.id),
    } : null;
    const scoreOf = (h) => boardType ? (Number((h.scores || {})[boardType.id]) || 0)
      : isMasterBoard ? masterScoreOf(h, __masterScoreCtx)
      : (h.points || 0);
    // 兼容旧战绩：早期结算可能没写 tournamentType，这里用「赛事镜像」补判大师赛
    const __masterIds = new Set((tournaments || [])
      .filter(t => t && String(t.type || '') === 'master')
      .map(t => t.id));
    // 自定义榜单：只统计命中「赛事类型 + 日期范围」的场次（无匹配 = 空榜）
    const inCb = (h) => customBoardMatch(customBoard, h);
    const cbIds = customBoard ? new Set(customBoard.tournamentIds || []) : null;
    const isMasterRec = (h) => isMasterEvent(h)
      || (!h.tournamentType && __masterIds.has(h.tournamentId));
    const rankings = allUsers.map(u => {
      const fullHistory = u.history || [];
      // 赛季视图：只统计归属该赛季的战绩；终身视图：全部
      const historyAll = filterBySeason ? fullHistory.filter(h => historySeasonId(h, _seasons, _defSeason) === seasonParam) : fullHistory;
      // 本榜统计口径：大师赛榜只取「大师赛」场次；自定义榜只取所选赛事；其余榜单取全部赛事（含大师赛）
      const history = isMasterBoard ? historyAll.filter(isMasterRec)
        : cbIds ? historyAll.filter(inCb)
        : historyAll;
      const lifeHistory = isMasterBoard ? fullHistory.filter(isMasterRec)
        : cbIds ? fullHistory.filter(inCb)
        : fullHistory;
      const scorePoints = history.reduce((s, h) => s + scoreOf(h), 0);       // 积分榜得分（所选赛季口径）
      const lifetimePoints = lifeHistory.reduce((s, h) => s + scoreOf(h), 0); // 当前榜单终身累计（供参考）
      // 账户段位恒按「全部赛事」的内置积分（不受榜单切换 / 大师赛口径影响）
      const builtinPoints = historyAll.reduce((s, h) => s + (h.points || 0), 0);
      const participations = history.length;
      const cashes = history.filter(h => h.cashed).length;
      const wins = history.filter(h => h.position === 1).length;
      // 维度榜的展示值（积分榜则等于榜内得分）
      const metricValue = metricKey === 'winrate'
        ? (participations ? Math.round(wins / participations * 1000) / 10 : 0)
        : metricKey === 'cashes' ? cashes
        : metricKey === 'participations' ? participations
        : scorePoints;
      const best = history.length ? Math.min(...history.map(h => h.position || 9999)) : null;
      const dates = history.map(h => h.date || '').filter(Boolean);
      const raH = historyRebuy(u);
      const ra = raH || snapRebuy.get(u.id) || { rebuy: 0, addon: 0 };
      return {
        id: u.id,
        memberNo: u.memberNo || 0,
        memberNoFormatted: formatMemberNo(u.memberNo || 0),
        nickname: u.nickname,
        avatar: u.avatar || '',
        points: metricValue,    // 当前榜单展示值（积分 / % / 次 / 场）
        boardValue: metricValue,
        boardUnit,              // 展示单位：分 / % / 次 / 场
        scorePoints,            // 榜内积分原始值（维度榜下也保留，便于前端展示）
        lifetimePoints,         // 当前榜单终身累计（供参考）
        board: boardId,         // 当前榜单 id
        boardName,
        boardIcon,
        builtinPoints,          // 内置积分（全部赛事口径，段位取它）
        lifetime: Object.assign(statsOf(lifeHistory), { boardPoints: lifetimePoints }), // 总计口径（大师赛榜只用大师赛场次）
        boardScope: isMasterBoard ? 'master' : (cbIds ? 'custom' : 'all'), // 统计口径：master=仅大师赛 / custom=所选赛事 / all=全部赛事
        seasonId: filterBySeason ? seasonParam : '__all__',
        participations,
        cashes,
        wins,
        runnerUps: history.filter(h => h.position === 2).length,
        thirds: history.filter(h => h.position === 3).length,
        bestPosition: best,
        winRate: participations ? Math.round(wins / participations * 1000) / 10 : 0,
        cashRate: participations ? Math.round(cashes / participations * 1000) / 10 : 0,
        totalTickets: history.reduce((s, h) => s + (h.ticketsAwarded || 0), 0),
        totalMonthly: history.reduce((s, h) => s + (h.monthlyAwarded || 0), 0),
        totalPoints: scorePoints,
        totalRebuys: ra.rebuy,
        totalAddons: ra.addon,
        latestDate: dates.length ? dates.sort().slice(-1)[0] : '',
        // 说明：曾下发 eventIds（每人最多 50 个赛事 id）供「按场次去重」，但客户端无任何消费方，
        // 千级用户时单这一项就占响应体约 40%，故移除（如后续需要可加 ?withEvents=1 按需返回）。
        // 剩余资产（实时）：赛事统计「剩余门票 / 剩余月票 / 剩余冠军卡」列直接取用，与账号当前余额同源
        tickets: u.tickets || 0,
        monthlyTickets: u.monthlyTickets || 0,
        championCards: u.championCards || 0,
        tier: computeTier(builtinPoints), // 账户段位恒按内置积分（与榜单切换无关）
        // 本榜称号：按本榜指标评定（胜率 / 进圈次数 / 参赛场次 / 榜内积分），与账户段位互不影响
        boardTier: computeBoardTier(boardId, metricValue),
      };
    })
    // 排序：维度榜按各自维度；积分榜赛季视图按榜内积分，终身视图按冠军次数（原口径）
    // 末尾统一用 memberNo 升序兜底：0 参赛/新注册用户分值相同也能稳定排序（老账号在前，新号在后）
      .sort(metricKey === 'winrate'
        ? ((a, b) => b.points - a.points || b.wins - a.wins || b.participations - a.participations || b.cashes - a.cashes || (a.memberNo || 0) - (b.memberNo || 0))
        : metricKey === 'cashes'
          ? ((a, b) => b.cashes - a.cashes || b.wins - a.wins || b.participations - a.participations || (a.memberNo || 0) - (b.memberNo || 0))
          : metricKey === 'participations'
            ? ((a, b) => b.participations - a.participations || b.wins - a.wins || b.cashes - a.cashes || (a.memberNo || 0) - (b.memberNo || 0))
            : (filterBySeason || isMasterBoard)
              ? ((a, b) => b.points - a.points || b.wins - a.wins || b.cashes - a.cashes || b.runnerUps - a.runnerUps || b.participations - a.participations || (a.memberNo || 0) - (b.memberNo || 0))
              : ((a, b) =>
                b.wins - a.wins || b.runnerUps - a.runnerUps || b.thirds - a.thirds ||
                b.cashes - a.cashes || b.totalPoints - a.totalPoints || (a.memberNo || 0) - (b.memberNo || 0)));
    // 大师赛榜：只列参加过大师赛的人（口径不变）。
    // 其它榜单：列出全部启用用户——0 参赛 / 新注册用户也进榜（0 分排末尾），
    // 这样新用户才能在「排名」页与「我的排名」里看到自己（旧逻辑赛季视图会把 0 参赛者整批剔除）。
    const finalRankings = (isMasterBoard || cbIds) ? rankings.filter(r => r.participations > 0) : rankings;
    finalRankings.forEach((r, i) => { r.rank = i + 1; });
    // 大规模保护：万级用户时整表可达数 MB（小程序 setData 也会超 1MB）。
    // 默认只下发前 N 名 + 调用者自己那一行（前端据此展示「我的排名」），?limit=all 可取全量。
    const _selfId = String(url.searchParams.get('selfId') || '').trim();
    const _limitRaw = String(url.searchParams.get('limit') || '').trim().toLowerCase();
    const _limit = _limitRaw === 'all' ? 0 : Math.max(0, parseInt(_limitRaw, 10) || 300);
    const _total = finalRankings.length;
    const _self = _selfId ? (finalRankings.find(r => r.id === _selfId) || null) : null;
    const _sliced = _limit > 0 ? finalRankings.slice(0, _limit) : finalRankings;
    const _payload = {
      ok: true, rankings: _sliced,
      total: _total, limited: _limit > 0 && _total > _limit, limit: _limit,
      self: _self,                                   // 调用者本人排名行（即使在 N 名之外）
      seasonId: filterBySeason ? seasonParam : '__all__', seasons: _seasons, defaultSeasonId: _defSeason,
      // 榜单元信息：默认内置积分；scoreTypes 供前端渲染「榜单切换」
      board: boardId,
      boardName,
      boardIcon,
      boardUnit,
      boardScope: isMasterBoard ? 'master' : (cbIds ? 'custom' : 'all'),
      boardSeasonDefault: boardDefault,           // 该榜单生效的默认赛季（前端切榜后据此同步选择器）
      boardSeasons: Object.assign({}, serverConfig.boardSeasons || {}), // 全部榜单的赛季配置（前端可预判）
      boardTournamentIds: customBoard ? customBoard.tournamentIds : [], // 兼容旧赛事组合榜
      boardTypes: customBoard ? customBoard.types : [],                 // 自定义榜：所选赛事类型
      boardDateFrom: customBoard ? customBoard.dateFrom : '',           // 自定义榜：起始日期
      boardDateTo: customBoard ? customBoard.dateTo : '',               // 自定义榜：结束日期
      // 榜单切换清单：内置积分 → 大师赛（固定榜）→ 自定义榜单（按赛事组合）→ 自定义积分 → 维度榜
      boards: [
        { id: 'points', name: '积分', icon: '⭐', unit: '分', builtin: true, archived: false },
        { id: MASTER_BOARD_ID, name: MASTER_BOARD_NAME, icon: MASTER_BOARD_ICON, unit: '分', builtin: true, master: true, scope: 'master', archived: false },
      ].concat(
        customBoardsList().map(b => ({ id: b.id, name: b.name, icon: b.icon, unit: '分', custom: true, scope: 'custom', archived: false, builtin: false, types: b.types, dateFrom: b.dateFrom, dateTo: b.dateTo, tournamentIds: b.tournamentIds })),
        // 与大师赛榜重名的自定义类型不再单独成榜（避免「两个大师赛榜、数据不同」）
        boardScoreTypes().map(t => ({ id: t.id, name: t.name, icon: t.icon, color: t.color, unit: '分', archived: t.archived, builtin: false })),
        Object.keys(RANK_METRIC_BOARDS).map(k => ({ id: k, name: RANK_METRIC_BOARDS[k].name, icon: RANK_METRIC_BOARDS[k].icon, unit: RANK_METRIC_BOARDS[k].unit, metric: true, archived: false, builtin: false }))),
      scoreTypes: scoreTypesList(),
      // 被并入大师赛榜的自定义类型（管理端可据此提示，选手端不展示）
      mergedIntoMaster: scoreTypesList({ includeArchived: true }).filter(t => isMasterLikeScoreName(t.name)).map(t => ({ id: t.id, name: t.name })),
    };
    const _plain = JSON.stringify(_payload);
    const _entry = respCacheSet(_ck, _plain);
    return sendJSONCached(res, _plain, _entry && _entry.gz);
  }

  // 合并排行榜（管理端）：线上注册用户 + 本地会员镜像，统一按同一口径排名
  if (method === 'GET' && pathname === '/api/admin/rankings-all') {
    const me = requireAdmin(req);
    if (!me) return sendJSON(res, 401, { error: '请先登录管理后台' });
    // 赛季过滤：?season=<id> 只看该赛季；缺省 = 最新赛季（无赛季时 = 终身累计）；?season=__all__ = 终身累计
    const rawSeason = url.searchParams.get('season');
    let seasonParam = rawSeason === null ? (defaultDisplaySeasonId() || '__all__') : rawSeason;
    if (!seasonParam) seasonParam = '__all__';
    const filterBySeason = seasonParam !== '__all__';
    const _seasons = serverConfig.seasons || [];
    const _defSeason = serverConfig.defaultSeasonId || '';
    const build = (u, source) => {
      const fullHistory = u.history || [];
      const history = filterBySeason ? fullHistory.filter(h => historySeasonId(h, _seasons, _defSeason) === seasonParam) : fullHistory;
      const points = history.reduce((s, h) => s + (h.points || 0), 0);
      const lifetimePoints = (typeof u.points === 'number') ? u.points : fullHistory.reduce((s, h) => s + (h.points || 0), 0);
      const best = history.length ? Math.min(...history.map(h => h.position || 9999)) : null;
      return {
        id: u.id, source,
        memberNo: u.memberNo || 0,
        memberNoFormatted: formatMemberNo(u.memberNo || 0),
        nickname: u.nickname || u.name || '',
        avatar: u.avatar || '',
        points,
        lifetimePoints,
        lifetime: statsOf(fullHistory), // 总计口径（总参赛 / 总进圈 / 总冠军 / 总积分，另含各自定义积分累计）
        seasonId: filterBySeason ? seasonParam : '__all__',
        participations: history.length,
        cashes: history.filter(h => h.cashed).length,
        wins: history.filter(h => h.position === 1).length,
        runnerUps: history.filter(h => h.position === 2).length,
        thirds: history.filter(h => h.position === 3).length,
        bestPosition: best,
        totalTickets: history.reduce((s, h) => s + (h.ticketsAwarded || 0), 0),
        totalMonthly: history.reduce((s, h) => s + (h.monthlyAwarded || 0), 0),
        totalPoints: points,
        tickets: u.tickets || 0,
        monthlyTickets: u.monthlyTickets || 0,
        championCards: u.championCards || 0,
        tier: computeTier(points), // 段位按所选范围积分（赛季口径；全部时=终身）
      };
    };
    const _seenPhones = new Set(users.filter(u => !u.disabled && u.phone).map(u => String(u.phone).trim()));
    const _normPhone = p => (p ? String(p).trim() : '');
    let rankings = users.filter(u => !u.disabled).map(u => build(u, 'online'))
      .concat(((localFlow && localFlow.members) || []).filter(m => !m.disabled && !_seenPhones.has(_normPhone(m.phone))).map(m => build(m, 'local')))
      .sort(filterBySeason
        ? ((a, b) => b.points - a.points || b.wins - a.wins || b.cashes - a.cashes || b.runnerUps - a.runnerUps || b.participations - a.participations || (a.memberNo || 0) - (b.memberNo || 0))
        : ((a, b) => b.wins - a.wins || b.runnerUps - a.runnerUps || b.thirds - a.thirds || b.cashes - a.cashes || b.totalPoints - a.totalPoints || (a.memberNo || 0) - (b.memberNo || 0)));
    // 与选手端一致：包含全部启用用户（0 参赛 / 新注册也展示），0 分排末尾
    rankings.forEach((r, i) => { r.rank = i + 1; });
    return sendJSON(res, 200, { ok: true, rankings, seasonId: filterBySeason ? seasonParam : '__all__', seasons: _seasons, defaultSeasonId: _defSeason, online: users.length, local: ((localFlow && localFlow.members) || []).length });
  }

  if (method === 'GET' && pathname.startsWith('/api/tournament-history/')) {
    const tid = decodeURIComponent(pathname.slice('/api/tournament-history/'.length));
    const qName = String(url.searchParams.get('name') || '').trim();
    const qDate = String(url.searchParams.get('date') || '').trim();
    // 占位 id（前端没有真实 tournamentId 时用 by-name 之类的路径片段）一律视为「无 id」
    const idUsable = (v) => !!v && ['undefined', 'null', 'by-name', 'byname', '0', '-'].indexOf(String(v).toLowerCase()) < 0;
    let snap = idUsable(tid) ? tournamentHistory[tid] : null;
    let resolvedId = idUsable(tid) ? tid : '';
    // 旧战绩记录可能没有 tournamentId（早期结算 / 迁移数据）：按「赛事名 + 日期」在快照里反查
    if (!snap && qName) {
      const keys = Object.keys(tournamentHistory || {});
      for (const k of keys) {
        const s = tournamentHistory[k];
        const nm = s && s.tournament && String(s.tournament.name || '').trim();
        if (!nm || nm !== qName) continue;
        if (qDate) {
          const fd = String((s.tournament && (s.tournament.finishedAt || s.tournament.startedAt)) || '');
          if (fd.slice(0, 10) !== qDate.slice(0, 10)) continue;
        }
        snap = s; resolvedId = k; break;
      }
    }
    if (snap) {
      // 响应时补全参赛者头像（旧快照没有 avatar 字段，按 memberId 从账号资料动态补齐）
      const out = Object.assign({}, snap);
      if (Array.isArray(snap.standings)) out.standings = withStandingAvatars(snap.standings, snap.tournament && snap.tournament.players);
      // 快照里的 tournament.players 也同步最新昵称/头像（部分客户端用 players 渲染名单）
      if (snap.tournament && Array.isArray(snap.tournament.players)) {
        const curById = new Map(users.map(u => [u.id, u]));
        out.tournament = Object.assign({}, snap.tournament, {
          players: snap.tournament.players.map(p => {
            const u = (p && p.memberId) ? curById.get(p.memberId) : null;
            if (!u) return p;
            const np = Object.assign({}, p);
            if (u.nickname) np.name = u.nickname;
            if (u.avatar) np.avatar = u.avatar;
            return np;
          }),
        });
      }
      // 旧快照没有 tags/features：从赛事镜像回填，保证「比赛详情」始终展示赛事标签
      const _ot = out.tournament || {};
      if (!(Array.isArray(_ot.tags) && _ot.tags.length) || !String(_ot.features || '').trim()) {
        const _mir = (resolvedId && (tournaments || []).find(x => x && x.id === resolvedId))
          || (_ot.name && (tournaments || []).find(x => x && String(x.name || '').trim() === String(_ot.name).trim()))
          || null;
        out.tournament = Object.assign({}, _ot, {
          tags: (Array.isArray(_ot.tags) && _ot.tags.length) ? _ot.tags : ((_mir && Array.isArray(_mir.tags)) ? _mir.tags.slice() : []),
          features: String(_ot.features || '').trim() || (_mir && _mir.features) || '',
        });
      }
      return sendJSON(res, 200, { ok: true, ...out });
    }
    // ── 兜底：无结算快照也能看「战绩详情」──
    // 老数据 / 迁移导入 / 快照被清理时，tournament_history.json 里可能没有该场，
    // 旧实现直接 404 → 选手档案里点任何一场都提示「暂无历史详情」（用户侧即「无法查看战绩详情」）。
    // 这里改为：用「赛事镜像 + 所有账号 history 中该场记录」还原一份明细。
    // 没有 id 时按「赛事名 + 日期」匹配 history 记录。
    const matchHist = (hh) => {
      if (!hh) return false;
      if (idUsable(tid)) return hh.tournamentId === tid;
      if (!qName) return false;
      if (String(hh.tournamentName || '').trim() !== qName) return false;
      if (qDate && String(hh.date || '').slice(0, 10) !== qDate.slice(0, 10)) return false;
      return true;
    };
    const mirror = (idUsable(tid) && (tournaments || []).find(x => x && x.id === tid))
      || (qName ? (tournaments || []).find(x => x && String(x.name || '').trim() === qName) : null);
    const rows = [];
    (users || []).forEach((u) => {
      (u.history || []).forEach((hh) => {
        if (!matchHist(hh)) return;
        rows.push({
          memberId: u.id,
          memberNo: u.memberNo || 0,
          name: u.nickname || '',
          position: hh.position || 9999,
          totalPlayers: hh.totalPlayers || 0,
          // 还原「赛事表头」所需的信息（无快照时只能从战绩记录里取）
          tournamentName: hh.tournamentName || '',
          tournamentType: hh.tournamentType || '',
          date: hh.date || '',
          startedAt: hh.startedAt || '',
          finishedAt: hh.finishedAt || '',
          cash: {
            tickets: hh.ticketsAwarded || 0,
            monthly: hh.monthlyAwarded || 0,
            points: hh.points || 0,
            custom: hh.customRewards || [],
          },
          scores: hh.scores || null,
          rebuyCount: hh.rebuyCount || 0,
          addonCount: hh.addonCount || 0,
          pointsBlocked: hh.pointsBlocked || null,
        });
      });
    });
    if (!mirror && !rows.length) {
      return sendJSON(res, 404, { error: '该比赛既无结算快照，也没有任何账号战绩记录（可能发生在系统启用战绩功能之前）' });
    }
    rows.sort((a, b) => (a.position || 9999) - (b.position || 9999));
    const first = rows[0] || {};
    const t = mirror || {};
    // 兜底还原也把赛事镜像里的规则字段一起下发（报名/Rebuy/Addon 门票、盲注结构、奖励圈等），
    // 否则管理后台「比赛详情」的「比赛规则 / 奖励圈配置」区块在无快照时全空
    const mk = (f, fb) => (t[f] !== undefined && t[f] !== null ? t[f] : fb);
    return sendJSON(res, 200, {
      ok: true,
      synthesized: true, // 前端据此提示「该场为简化还原」
      tournament: {
        id: resolvedId || (first.tournamentId || ''),
        name: t.name || first.tournamentName || qName || '比赛详情',
        type: t.type || (first && first.tournamentType) || 'daily',
        tags: (Array.isArray(t.tags) && t.tags.length) ? t.tags.slice() : (Array.isArray(first.tags) ? first.tags.slice() : []),
        features: String(t.features || first.features || '').trim(),
        status: t.status || '',
        tableSize: mk('tableSize', 0),
        startingStack: mk('startingStack', 0),
        blindStructureName: mk('blindStructureName', ''),
        entryTickets: mk('entryTickets', 1),
        rebuyTickets: mk('rebuyTickets', 1),
        addonTickets: mk('addonTickets', 1),
        buyIn: mk('buyIn', 0),
        guarantee: mk('guarantee', 0),
        payoutPlaces: mk('payoutPlaces', 0),
        payoutTickets: mk('payoutTickets', []),
        payoutMonthlyTickets: mk('payoutMonthlyTickets', []),
        payoutPoints: mk('payoutPoints', []),
        customRewards: mk('customRewards', []),
        specialPrizes: mk('specialPrizes', []),
        startedAt: t.startedAt || first.startedAt || '',
        finishedAt: t.finishedAt || first.finishedAt || first.date || '',
        totalPlayers: (t.players && t.players.length) || first.totalPlayers || rows.length,
        // 规则字段：无快照时从赛事镜像取（镜像 = 当前 tournaments 里的同 id / 同名赛事），
        // 与结算快照同字段名，前端「有值才显示」，镜像也没有则整项不出现
        levelDuration: t.levelDuration || 0,
        levelDurations: (t.levelDurations && typeof t.levelDurations === 'object') ? t.levelDurations : null,
        currentLevel: t.currentLevel || 0,
        blindStructure: Array.isArray(t.blindStructure) ? t.blindStructure : [],
        breakInterval: t.breakInterval || 0, breakDuration: t.breakDuration || 0,
        rebuyEnabled: !!t.rebuyEnabled, rebuyMaxLevels: t.rebuyMaxLevels || 0, rebuyMaxTimes: t.rebuyMaxTimes || 0,
        addonEnabled: !!t.addonEnabled, addonMaxLevels: t.addonMaxLevels || 0, addonMaxTimes: t.addonMaxTimes || 0, addonStack: t.addonStack || 0,
        maxPlayers: t.maxPlayers || 0, maxTables: t.maxTables || 0,
        signupDeadlineMinutes: t.signupDeadlineMinutes || 0, lateRegLevels: t.lateRegLevels || 0,
        paymentMode: t.paymentMode || '',
      },
      standings: withStandingAvatars(rows, (mirror && mirror.players) || []),
    });
  }

  // 查看其他选手公开档案（供点击头像/排行榜行查看）
  if (method === 'GET' && pathname.startsWith('/api/user-profile/')) {
    const memberNoOrId = decodeURIComponent(pathname.slice('/api/user-profile/'.length));
    const selfUser = findUserByToken(url.searchParams.get('token'));
    const adminMe = requireAdmin(req);
    // 兼容按编号或按 id 查询
    let target = users.find(u => String(u.memberNo) === memberNoOrId)
              || users.find(u => u.id === memberNoOrId);
    // 管理员额外支持按手机号匹配：比赛名单里的 memberId 可能因账号重建 / 数据迁移而失效
    // （旧 id 已不存在），用手机号兜底找回，避免「选手管理」点开档案报「用户不存在」。
    if (!target && adminMe && /^\d{6,20}$/.test(memberNoOrId)) {
      target = users.find(u => String(u.phone || '').trim() === memberNoOrId);
    }
    if (!target) return sendJSON(res, 404, { error: '用户不存在' });
    if (isDisabled(target)) return sendJSON(res, 403, { error: '账号已被禁用' });
    // 档案可见性：管理员看任何选手 → 完整；本人看自己 → 完整；选手互看 → 仅公开档案（不暴露邮箱/手机/账号名/余额）
    const canSeeFull = !!adminMe || !!(selfUser && selfUser.id === target.id);
    // 数据行权限：分店管理员看会员档案时同样按门店作用域返回（余额/门票=本店值、流水只含本店、storeAssets 清空）；
    // 超管保持全局完整视图。此前此处未传 scope，导致店长能通过档案接口看到该用户其他门店的资产。
    const profileScope = isStoreAdmin(adminMe)
      ? { storeId: resolveScopeStore(adminMe, url.searchParams.get('storeId')) || MAIN_STORE_ID }
      : null;
    const pub = canSeeFull ? publicUser(target, profileScope) : publicProfile(target);
    return sendJSON(res, 200, {
      ok: true,
      user: pub,
      // 注册用户之间不可查看他人详细战绩：仅管理员或本人可拿到「最近战绩」明细，其他人为空（只保留统计）
      recentHistory: canSeeFull ? (target.history || []).slice(0, 10) : [],
      // 权威可见性标记：客户端据此决定是否渲染「最近战绩」区块（不再靠 id/编号自行猜身份）
      canViewHistory: canSeeFull,
    });
  }

  // 服务器配置（选手端读取：门票价格、俱乐部名称；管理端保存时同步）
  // 法律文本（用户服务协议 + 隐私政策）：注册页与「我的」页展示，web 端统一从此读取
  if (method === 'GET' && pathname === '/api/legal') {
    return sendJSON(res, 200, {
      ok: true, updatedAt: LEGAL_DOCS.updatedAt,
      agreement: LEGAL_DOCS.agreement, privacy: LEGAL_DOCS.privacy,
    });
  }

  if (method === 'GET' && pathname === '/api/config') {
    return sendJSON(res, 200, {
      ok: true,
      ticketPrice: serverConfig.ticketPrice > 0 ? serverConfig.ticketPrice : 100,
      clubName: serverConfig.clubName || '',
      // 自定义 Logo：dataURL 图片 或 emoji/短文本（登录/注册页与顶栏品牌位展示；空 = 默认俱乐部图标）
      logo: serverConfig.logo || '',
      // 选手风采栏目开关：开启后选手端 web / 小程序展示「风采」导航与页面
      showcaseEnabled: !!showcase.enabled,
      soundType: serverConfig.soundType || 'ding', // 大屏最后 5 秒提示音
      seasons: serverConfig.seasons || [],          // 赛季列表（名称/时间/归档），供客户端展示
      defaultSeasonId: serverConfig.defaultSeasonId || '',
      // 全站通知（公告）：正文 + 图片 + 附件（素材 URL 已带 API Key，客户端可直接预览）
      notice: noticeForClient(),
      // 验证方式可用性：客户端据此决定是否显示「手机验证码 / 邮箱验证码」入口，避免点了才报错
      smsReady: isSmsReady(),
      // 手机验证码登录/注册/找回密码 总开关（后台可配）：开启才展示并校验相关流程
      phoneAuth: phoneAuthOn(),
      smsProvider: isSmsReady() ? smsConfig().provider : '',
      emailReady: isEmailReady(),
      // 充值入口开关：开启后选手端（web/小程序）展示充值入口
      recharge: rechargeOn(),
      // 门店（分店）列表：供选手端 / 小程序充值时选择「充值到哪个门店」（不含财务等敏感数据）
      stores: stores.filter(s => s.status !== 'disabled').map(s => ({ id: s.id, name: s.name, isMain: !!s.isMain })),
      // 自定义积分类型（大师积分等）：选手端据此渲染「榜单切换」，与内置积分榜单相互独立
      // 与大师赛榜重名的类型不下发（它们已并入大师赛榜，避免出现两个「大师赛」）
      scoreTypes: scoreTypesList().filter(t => !isMasterLikeScoreName(t.name)),
      mergedIntoMaster: scoreTypesList({ includeArchived: true }).filter(t => isMasterLikeScoreName(t.name)).map(t => ({ id: t.id, name: t.name })),
      // 赛事标签内置预设：后台「赛事标签」编辑器点选，新建赛事无需重复输入
      tagPresets: Array.isArray(serverConfig.tagPresets) ? serverConfig.tagPresets : [],
      // 前端版本号（小程序「我的」页展示，便于确认是否已升级）
      build: computeBuildId(),
    });
  }

  // 赛事标签内置预设：GET 读取 / POST 更新（后台「赛事标签」编辑器点选）
  if (method === 'GET' && pathname === '/api/admin/tag-presets') {
    if (!requireAdmin(req)) return sendJSON(res, 401, { error: '请先登录管理后台' });
    return sendJSON(res, 200, { ok: true, tagPresets: Array.isArray(serverConfig.tagPresets) ? serverConfig.tagPresets : [] });
  }
  if (method === 'POST' && pathname === '/api/admin/tag-presets') {
    const me = requireAdmin(req);
    if (!me) return sendJSON(res, 401, { error: '请先登录管理后台' });
    const body = await readBody(req, undefined, res);
    const list = Array.isArray(body && body.tagPresets) ? body.tagPresets : [];
    const clean = [];
    for (const x of list) {
      const v = String(x || '').trim().slice(0, 12);
      if (v && clean.indexOf(v) < 0) clean.push(v);
      if (clean.length >= 40) break;
    }
    serverConfig.tagPresets = clean;
    saveJSON(CONFIG_FILE, serverConfig);
    logOperation(me, 'tournament_tag_presets', { context: `更新赛事标签预设（${clean.length} 个）` });
    return sendJSON(res, 200, { ok: true, tagPresets: clean });
  }

  // 门店（分店）公开列表：与 /api/config.stores 同源，独立端点便于刷新
  if (method === 'GET' && pathname === '/api/stores') {
    return sendJSON(res, 200, {
      ok: true,
      stores: stores.filter(s => s.status !== 'disabled').map(s => ({ id: s.id, name: s.name, isMain: !!s.isMain })),
    });
  }

  // 选手风采（公开）：仅当后台开启时返回内容；关闭时 enabled=false 且 items 为空
  // 照片支持 dataURL（旧数据）或 /api/notice-file/ 路径；视频为文件引用（输出带 apikey 的直链）
  if (method === 'GET' && pathname === '/api/showcase') {
    const _key = getApiKey();
    const _withKey = (u) => {
      const s = String(u || '');
      if (!s || !_key) return s;
      return s + (s.indexOf('?') >= 0 ? '&' : '?') + 'apikey=' + encodeURIComponent(_key);
    };
    const items = showcase.enabled ? (showcase.items || []).map((it) => {
      const o = Object.assign({}, it);
      if (typeof o.video === 'string' && o.video) o.video = _withKey(o.video);
      if (typeof o.photo === 'string' && o.photo.indexOf('/api/notice-file/') === 0) o.photo = _withKey(o.photo);
      return o;
    }) : [];
    return sendJSON(res, 200, { ok: true, enabled: !!showcase.enabled, items, clubName: serverConfig.clubName || '' });
  }

  // 盲注结构目录（供小程序「创建比赛」使用，与前端共用同一份结构库）
  if (method === 'GET' && pathname === '/api/blind-structures') {
    if (!blindLib) return sendJSON(res, 500, { error: '盲注结构库不可用' });
    const toItem = (key, s) => ({
      key, name: s.name, startingStack: s.startingStack,
      levels: s.levels, levelCount: (s.levels || []).length,
      category: s.category || '', mechanic: s.mechanic || null,
      suggestedDuration: s.suggestedDuration || null,
    });
    const regular = Object.keys(blindLib.BLIND_STRUCTURES || {}).map(k => toItem(k, blindLib.BLIND_STRUCTURES[k]));
    const entertainment = Object.keys(blindLib.ENTERTAINMENT_STRUCTURES || {}).map(k => toItem(k, blindLib.ENTERTAINMENT_STRUCTURES[k]));
    return sendJSON(res, 200, {
      ok: true,
      regular, entertainment,
      categories: blindLib.ENTERTAINMENT_CATEGORIES || {},
      types: (blindLib.TOURNAMENT_TYPES || null),
    });
  }

  // 选手余额自助兑换门票
  if (method === 'POST' && pathname === '/api/exchange-ticket') {
    const body = await readBody(req, undefined, res);
    flowOperator = '用户自助';
    const user = findUserByToken(body.token);
    if (!user) return sendJSON(res, 401, { error: '登录已失效，请重新登录' });
    if (isDisabled(user)) return sendJSON(res, 403, { error: '账号已被禁用，请联系管理员' });
    const result = apiExchangeTicket(user, body);
    if (result.error) return sendJSON(res, 400, { error: result.error });
    const _exStore = String(body.storeId || MAIN_STORE_ID);
    logOperation(user, 'exchange_ticket', { targetUser: { id: user.id, nickname: user.nickname }, context: `余额自助兑换 ${result.count} 张门票（¥${result.cost}）` + (storeNameById(_exStore) ? `（${storeNameById(_exStore)}）` : ''), meta: { count: result.count, cost: result.cost, unitPrice: serverConfig.ticketPrice, storeId: _exStore, balanceAfter: getStoreBalance(user, _exStore) }, storeId: _exStore });
    return sendJSON(res, 200, { ok: true, ...result });
  }

  // 比赛列表（选手端只读） -------
  if (method === 'GET' && pathname === '/api/tournaments') {
    // 赛事列表体积大（万级选手可达数 MB）：短缓存复用序列化 + gzip 结果，高并发下不再重复压缩
    const _tk = pathname + (url.search || '');
    const _th = respCacheGet(_tk);
    if (_th) return sendJSONCached(res, _th.plain, _th.gz);
    const _tentry = respCacheSet(_tk, JSON.stringify({ ok: true, tournaments }));
    return sendJSONCached(res, _tentry ? _tentry.plain : JSON.stringify({ ok: true, tournaments }), _tentry && _tentry.gz);
  }

  // 自助报名 -------
  if (method === 'POST' && pathname === '/api/signup') {
    const body = await readBody(req, undefined, res);
    flowOperator = '用户自助';
    const user = findUserByToken(body.token);
    if (!user) return sendJSON(res, 401, { error: '登录已失效，请重新登录' });
    if (isDisabled(user)) return sendJSON(res, 403, { error: '账号已被禁用，请联系管理员' });
    const result = apiSignup(user, body);
    if (result.error) return sendJSON(res, 400, { error: result.error });
    return sendJSON(res, 200, { ok: true, ...result });
  }

  if (method === 'POST' && pathname === '/api/withdraw') {
    const body = await readBody(req, undefined, res);
    flowOperator = '用户自助';
    const user = findUserByToken(body.token);
    if (!user) return sendJSON(res, 401, { error: '登录已失效，请重新登录' });
    if (isDisabled(user)) return sendJSON(res, 403, { error: '账号已被禁用，请联系管理员' });
    const result = apiWithdraw(user, body);
    if (result.error) return sendJSON(res, 400, { error: result.error });
    return sendJSON(res, 200, { ok: true, ...result });
  }

  if (method === 'POST' && pathname === '/api/rebuy') {
    const body = await readBody(req, undefined, res);
    flowOperator = '用户自助';
    const user = findUserByToken(body.token);
    if (!user) return sendJSON(res, 401, { error: '登录已失效，请重新登录' });
    if (isDisabled(user)) return sendJSON(res, 403, { error: '账号已被禁用，请联系管理员' });
    const result = apiRebuy(user, body);
    if (result.error) return sendJSON(res, 400, { error: result.error });
    return sendJSON(res, 200, { ok: true, ...result });
  }

  if (method === 'POST' && pathname === '/api/addon') {
    const body = await readBody(req, undefined, res);
    flowOperator = '用户自助';
    const user = findUserByToken(body.token);
    if (!user) return sendJSON(res, 401, { error: '登录已失效，请重新登录' });
    if (isDisabled(user)) return sendJSON(res, 403, { error: '账号已被禁用，请联系管理员' });
    const result = apiAddon(user, body);
    if (result.error) return sendJSON(res, 400, { error: result.error });
    return sendJSON(res, 200, { ok: true, ...result });
  }

  // 扫码登录 -------
  if (method === 'GET' && pathname === '/api/qr/register') {
    // 管理端"扫码注册"二维码内容：始终返回局域网可访问地址（自动识别本机 IP）
    const host = getPublicHost(req);
    const registerUrl = `http://${host}/user/register`;
    const { physical, fallback } = getLanIPs();
    const alternatives = (physical.length ? physical : fallback).map(ip => `http://${ip}:${PORT}/user/register`);
    return sendJSON(res, 200, { ok: true, host, registerUrl, alternatives });
  }

  if (method === 'POST' && pathname === '/api/qr-login/start') {
    const loginId = crypto.randomBytes(16).toString('hex');
    // 安全：loginId 会被印进二维码（公开可见，旁人拍照即可获得），因此不能单凭 loginId 兑换 token。
    // 额外生成 checkSecret 只返回给发起方（PC 端），轮询兑换 token 时必须一并提供。
    const checkSecret = crypto.randomBytes(24).toString('hex');
    qrSessions.set(loginId, {
      status: 'pending', userId: null, token: null, checkSecret,
      expiresAt: Date.now() + 120000, // 2 分钟有效
    });
    // 二维码内容：以请求的 Host 为准（手机可访问的局域网地址）；扫码后进入独立登录页 /user/qrlogin
    const qrText = `http://${getPublicHost(req)}/user/qrlogin?login=${loginId}`;
    return sendJSON(res, 200, { ok: true, loginId, checkSecret, qrText, expiresIn: 120 });
  }

  if (method === 'POST' && pathname === '/api/qr-login/check') {
    const body = await readBody(req, undefined, res);
    const s = qrSessions.get(body.loginId);
    if (!s || s.expiresAt < Date.now()) {
      qrSessions.delete(body.loginId);
      return sendJSON(res, 200, { ok: true, status: 'expired' });
    }
    if (s.status === 'success') {
      // 安全：仅发起该会话的客户端（持有 checkSecret）可兑换 token，防止旁人靠二维码上的
      // loginId 抢先兑换、劫持扫码者账号。secret 不匹配时不删除会话，让合法发起方仍能取回。
      const provided = String(body.checkSecret || '');
      if (!s.checkSecret || provided !== s.checkSecret) {
        return sendJSON(res, 403, { error: '无权获取该登录会话，请在发起扫码的设备上完成登录' });
      }
      qrSessions.delete(body.loginId); // 一次性使用
      const user = users.find(u => u.id === s.userId);
      if (!user) return sendJSON(res, 200, { ok: true, status: 'expired' });
      if (isDisabled(user)) return sendJSON(res, 403, { error: '账号已被禁用，请联系管理员' });
      return sendJSON(res, 200, { ok: true, status: 'success', token: user.token, user: publicUser(user) });
    }
    return sendJSON(res, 200, { ok: true, status: 'pending' });
  }

  if (method === 'POST' && pathname === '/api/qr-login/confirm') {
    const body = await readBody(req, undefined, res);
    const user = findUserByToken(body.token);
    if (!user) return sendJSON(res, 401, { error: '登录已失效，请重新登录' });
    if (isDisabled(user)) return sendJSON(res, 403, { error: '账号已被禁用，请联系管理员' });
    const s = qrSessions.get(body.loginId);
    if (!s || s.expiresAt < Date.now()) {
      qrSessions.delete(body.loginId);
      return sendJSON(res, 400, { error: '二维码已过期，请刷新后重试' });
    }
    if (s.status === 'success') {
      return sendJSON(res, 400, { error: '该二维码已被使用' });
    }
    s.status = 'success';
    s.userId = user.id;
    // 安全：不广播 qr_login_success（loginId 会泄露给无鉴权连接被抢兑 token）；发起方本就轮询 /api/qr-login/check
    return sendJSON(res, 200, { ok: true, nickname: user.nickname });
  }

  // 管理员登录（后台门禁） -------
  if (method === 'GET' && pathname === '/api/admin/status') {
    return sendJSON(res, 200, { ok: true, configured: Array.isArray(admins) && admins.length > 0 });
  }

  if (method === 'POST' && pathname === '/api/admin/setup') {
    if (admins.length > 0) return sendJSON(res, 400, { error: '管理员已配置，请直接登录' });
    const body = await readBody(req, undefined, res);
    const username = String(body.username || '').trim();
    const password = String(body.password || '');
    if (username.length < 2) return sendJSON(res, 400, { error: '管理员用户名至少 2 个字符' });
    if (password.length < 6) return sendJSON(res, 400, { error: '管理员密码至少 6 位' });
    const phone = normalizeAdminPhone(body.phone);
    const phoneErr = adminPhoneErr(phone);
    if (phoneErr) return sendJSON(res, 400, { error: phoneErr });
    const a = {
      id: genId('a'),
      username,
      passwordHash: hashPassword(password),
      token: genToken(),
      role: 'superadmin', // 首个管理员固定为超级管理员
      isSuperAdmin: true,
      createdAt: new Date().toISOString(),
    };
    if (phone) a.phone = phone;
    admins.push(a);
    saveAdmin();
    console.log(`[i] 超级管理员已初始化: ${username}${phone ? `（手机号 ${phone}）` : ''}`);
    return sendJSON(res, 200, { ok: true, token: a.token, username, phone: a.phone || '', role: a.role, isSuperAdmin: true });
  }

  if (method === 'POST' && pathname === '/api/admin/login') {
    const body = await readBody(req, undefined, res);
    if (!admins.length) return sendJSON(res, 400, { error: '尚未设置管理员，请先完成初始化' });
    const acc = String(body.username || '').trim();
    const a = findAdminByAccount(acc);
    if (!a || !verifyPassword(body.password, a.passwordHash)) {
      logAuthEvent('login_failed', acc, '账号或密码错误');
      return sendJSON(res, 401, { error: '管理员账号或密码错误' });
    }
    // 此前仅 requireAdmin 拦截，导致「登录成功但后台每个操作都提示请先登录」的迷惑状态。
    if (a.disabled) {
      logAuthEvent('login_failed', acc, '账号已被禁用');
      return sendJSON(res, 403, { error: '该管理员账号已被禁用，请联系超级管理员' });
    }
    // 每次登录刷新该管理员 token（旧会话失效）+ 记录最后登录时间（管理员活跃度统计）
    a.token = genToken();
    a.lastLoginAt = new Date().toISOString();
    saveAdmin();
    logOperation(a, 'login', { context: '管理员登录后台' });
    return sendJSON(res, 200, { ok: true, token: a.token, username: a.username, phone: a.phone || '', role: a.role, isSuperAdmin: !!a.isSuperAdmin, storeIds: Array.isArray(a.storeIds) ? a.storeIds : [] });
  }

  // 管理员「验证码登录」（邮箱 / 手机，二选一）——与选手端「验证码登录」同体验，免密码。
  // 安全：验证码必须由 purpose='admin-login' 签发（用途校验不匹配即拒），且同一账号连续失败 5 次即焚毁验证码。
  if (method === 'POST' && pathname === '/api/admin/login-code') {
    const body = await readBody(req, undefined, res);
    if (!admins.length) return sendJSON(res, 400, { error: '尚未设置管理员，请先完成初始化' });
    const via = body.via === 'phone' ? 'phone' : 'email';
    const account = String(body.account || '').trim();
    const code = String(body.code || '').trim();
    const label = channelLabel(via);
    if (!account) return sendJSON(res, 400, { error: `请输入已绑定的${label}` });
    if (via === 'phone' && !isValidPhone(account)) return sendJSON(res, 400, { error: '请输入正确的 11 位手机号' });
    if (via === 'email' && !isValidEmail(account)) return sendJSON(res, 400, { error: '请输入正确的邮箱地址' });
    if (!code) return sendJSON(res, 400, { error: `请输入${label}收到的验证码` });
    const fkey = via + ':' + account.toLowerCase();
    const fr = adminCodeLoginFails.get(fkey);
    if (fr && fr.until && fr.until > Date.now()) {
      return sendJSON(res, 429, { error: '验证码尝试次数过多，请重新获取验证码后再试' });
    }
    const a = via === 'phone' ? findAdminByPhone(account) : findAdminByEmail(account);
    if (!a) {
      logAuthEvent('login_failed', account, `验证码登录：该${label}未绑定管理员`);
      return sendJSON(res, 400, { error: `该${label}未绑定管理员账号` });
    }
    if (a.disabled) {
      logAuthEvent('login_failed', account, '账号已被禁用');
      return sendJSON(res, 403, { error: '该管理员账号已被禁用，请联系超级管理员' });
    }
    const cv = verifyChannelCode(via, account, code, 'admin-login');
    if (!cv.ok) {
      const n = (fr && fr.n ? fr.n : 0) + 1;
      if (n >= 5) {
        consumeChannelCode(via, account); // 连续失败：焚毁验证码，必须重新获取
        adminCodeLoginFails.set(fkey, { n, until: Date.now() + 10 * 60 * 1000 });
        logAuthEvent('login_failed', account, '验证码登录失败次数过多');
        return sendJSON(res, 429, { error: '验证码错误次数过多，请重新获取验证码后再试' });
      }
      adminCodeLoginFails.set(fkey, { n, until: 0 });
      logAuthEvent('login_failed', account, '验证码错误');
      return sendJSON(res, 400, { error: cv.error });
    }
    adminCodeLoginFails.delete(fkey);
    consumeChannelCode(via, account);
    a.token = genToken();
    a.lastLoginAt = new Date().toISOString();
    saveAdmin();
    logOperation(a, 'login', { context: `管理员验证码登录后台（${label}验证码）` });
    console.log(`[i] 管理员验证码登录: ${a.username}（${label}）`);
    return sendJSON(res, 200, { ok: true, token: a.token, username: a.username, phone: a.phone || '', role: a.role, isSuperAdmin: !!a.isSuperAdmin, storeIds: Array.isArray(a.storeIds) ? a.storeIds : [] });
  }

  if (method === 'GET' && pathname === '/api/admin/verify') {
    const a = requireAdmin(req);
    if (!a) return sendJSON(res, 401, { error: '登录已失效，请重新登录' });
    return sendJSON(res, 200, { ok: true, username: a.username, phone: a.phone || '', role: a.role, isSuperAdmin: !!a.isSuperAdmin, storeIds: Array.isArray(a.storeIds) ? a.storeIds : [] });
  }

  if (method === 'POST' && pathname === '/api/admin/logout') {
    const a = requireAdmin(req);
    if (a) {
      logOperation(a, 'logout', { context: '管理员退出后台' });
      a.token = null;
      saveAdmin();
    }
    return sendJSON(res, 200, { ok: true });
  }

  // 其余 /api/admin/* 接口统一要求管理员 token（充值/发门票/代操作/禁用/删除/镜像等）
  if (pathname.startsWith('/api/admin/')) {
    if (!requireAdmin(req)) return sendJSON(res, 401, { error: '请先登录管理后台' });
  }

  // ══ 需求文档「关键接口清单」命名对照层（1:1 对齐）════════════════════════
  // 说明：以下接口与内部实现同名同义，仅「对外命名 + 返回结构」按接口清单约定：
  //   · 返回统一为 { code, msg, data }（内部实现仍沿用本站原生 { ok, ... }）
  //   · 用户端接口的 user_id 一律从 token 解析，绝不接收前端传入
  //   · 后台查询类接口不接受 storeId 做过滤，过滤条件由服务端按管理员身份自动注入
  function sendApi(res, data, code) {
    const c = code || 200;
    return sendJSON(res, c, { code: c, msg: c === 200 ? 'success' : 'error', data: data === undefined ? {} : data });
  }
  function apiErr(res, code, msg) { return sendJSON(res, code, { code, msg, data: null }); }
  // 台账记录 → 接口清单约定的输出结构（assetType 为数字枚举，便于第三方对接）
  function ledgerOut(r) {
    return {
      recordId: r.id, storeId: r.storeId, storeName: r.storeId ? storeNameById(r.storeId) : '全局',
      viaStoreId: r.viaStoreId || null,
      assetType: r.assetTypeCode, assetTypeKey: r.assetType, assetTypeLabel: assetTypeLabel(r.assetType),
      changeAmount: r.changeAmount, beforeAmount: r.beforeAmount, afterAmount: r.afterAmount,
      bizType: r.bizType, bizTypeLabel: BIZ_TYPE_LABEL[r.bizType] || r.bizType, bizId: r.bizId,
      remark: r.remark, operator: r.operator, createTime: r.ts,
    };
  }

  // 1) 获取用户资产（当前选定门店）—— user_id 从 token 解析
  if (method === 'GET' && pathname === '/api/user/asset/getAsset') {
    const me = findUserByToken(url.searchParams.get('token'));
    if (!me) return apiErr(res, 401, '请先登录');
    const sid = String(url.searchParams.get('storeId') || MAIN_STORE_ID);
    if (!isActiveStore(sid)) return apiErr(res, 400, '门店不存在或已停用');
    return sendApi(res, {
      storeId: sid, storeName: storeNameById(sid),
      storeBalance: getStoreBalance(me, sid), storeTicket: getStoreTicket(me, sid),
      weekTicket: Number(me.weekTicket) || 0, monthTicket: Number(me.monthlyTickets) || 0,
      invitation: countUnusedInvitations(me), championCard: Number(me.championCards) || 0,
    });
  }

  // 2) 用户资产流水列表（个人流水）—— 只能查本人；storeId 仅在本用户内做门店筛选
  if (method === 'GET' && pathname === '/api/user/asset/recordList') {
    const me = findUserByToken(url.searchParams.get('token'));
    if (!me) return apiErr(res, 401, '请先登录');
    const sp = url.searchParams;
    const sid = (sp.get('storeId') || '').trim();
    const pageNum = Math.max(1, parseInt(sp.get('pageNum') || sp.get('page') || '1', 10) || 1);
    const pageSize = Math.min(100, Math.max(1, parseInt(sp.get('pageSize') || '20', 10) || 20));
    let rows = assetRecords.filter(r => r.userId === me.id);
    if (sid) rows = rows.filter(r => r.storeId === sid);
    const at = sp.get('assetType') || '';
    if (at) rows = rows.filter(r => r.assetType === at || String(r.assetTypeCode) === String(at));
    return sendApi(res, {
      total: rows.length, pageNum, pageSize,
      list: rows.slice((pageNum - 1) * pageSize, pageNum * pageSize).map(ledgerOut),
    });
  }

  // 3) 门店充值（充门店余额）—— outTradeNo 幂等：同一单号只生成一笔订单
  if (method === 'POST' && pathname === '/api/user/recharge/storeRecharge') {
    const body = await readBody(req, undefined, res);
    const me = findUserByToken(body && (body.token || url.searchParams.get('token')));
    if (!me) return apiErr(res, 401, '请先登录');
    if (isDisabled(me)) return apiErr(res, 403, '账号已被禁用');
    if (!rechargeOn()) return apiErr(res, 403, '充值功能未开启');
    const cfg = rechargeCfg();
    const amount = Math.round((Number(body.rechargeAmount) || 0) * 100) / 100;
    if (!(amount >= cfg.minAmount) || !(amount <= cfg.maxAmount)) {
      return apiErr(res, 400, `充值金额需在 ¥${cfg.minAmount} ~ ¥${cfg.maxAmount} 之间`);
    }
    const sid = String(body.storeId || MAIN_STORE_ID);
    if (!isActiveStore(sid)) return apiErr(res, 400, '所选门店不存在或已停用');
    const outTradeNo = String(body.outTradeNo || '').trim().slice(0, 64);
    if (outTradeNo) {
      const dup = rechargeOrders().find(o => o.userId === me.id && o.outTradeNo === outTradeNo);
      if (dup) return sendApi(res, { orderId: dup.id, payUrl: '', status: dup.status === 'paid' ? 'PAID' : 'WAIT_PAY', duplicate: true });
    }
    const channel = body.channel === 'alipay' ? 'alipay' : 'wechat';
    const order = {
      id: genId('ro'), userId: me.id, memberNo: me.memberNo, nickname: me.nickname,
      amount, channel, status: 'pending', storeId: sid, outTradeNo: outTradeNo || null,
      mode: 'mock', provider: 'mock', createdAt: new Date().toISOString(), paidAt: null,
    };
    rechargeOrders().unshift(order);
    saveRechargeOrders();
    logOperation(me, 'recharge_create', {
      targetUser: { id: me.id, nickname: me.nickname },
      context: `发起充值 ¥${amount}（${channel === 'wechat' ? '微信' : '支付宝'} · 模拟流程 · 订单 ${order.id}）`,
      meta: { orderId: order.id, channel, amount, mode: order.mode, status: order.status, storeId: sid, outTradeNo: outTradeNo || '' },
      storeId: sid,
    });
    return sendApi(res, { orderId: order.id, payUrl: '', status: 'WAIT_PAY', storeId: sid, amount });
  }

  // 4) 消费核销（用户端 / 前台 POS）—— 与 /api/consume/verify 同一实现（performConsume）
  if (method === 'POST' && pathname === '/api/user/consume/verify') {
    const body = await readBody(req, undefined, res);
    const admin = requireAdmin(req);
    let user = null, actor = '系统', opType = 'system';
    const _st = String(body.storeId || MAIN_STORE_ID);
    if (admin) {
      user = users.find(u => u.id === body.userId) || null;
      if (!user) return apiErr(res, 400, '用户不存在');
      actor = admin.username; opType = 'admin';
    } else {
      user = findUserByToken(body.token || url.searchParams.get('token'));
      if (!user) return apiErr(res, 401, '请先登录');
      actor = '用户自助'; opType = 'user';
    }
    if (!isActiveStore(_st)) return apiErr(res, 400, '门店不存在或已停用');
    if (admin && !canAccessStore(admin, _st)) return apiErr(res, 403, '无权操作该门店');
    const r = performConsume(user, {
      storeId: _st, consumeCount: body.consumeCount, bizNo: body.bizNo,
      remark: body.consumeRemark, actor, operatorType: opType, admin: admin || null,
    });
    if (r.error) return apiErr(res, r.status || 400, r.error);
    if (admin) {
      logOperation(admin, 'consume_verify', {
        targetUser: { id: user.id, nickname: user.nickname, memberNo: user.memberNo || 0 },
        context: `消费核销 ${r.consumeCount}（${storeNameById(_st)} · 单号 ${r.bizNo}）`,
        meta: { bizNo: r.bizNo, consumeCount: r.consumeCount, detail: r.consumeDetail, storeId: _st },
        storeId: _st,
      });
    }
    return sendApi(res, {
      success: true, bizNo: r.bizNo, storeId: _st,
      consumeDetail: r.consumeDetail.map(d => ({ assetType: d.assetTypeCode, assetTypeKey: d.assetTypeKey, usedNum: d.usedNum })),
      remainStoreBalance: r.remainStoreBalance, remainStoreTicket: r.remainStoreTicket,
      remainWeekTicket: r.remainWeekTicket, remainMonthTicket: r.remainMonthTicket, remainInvitation: r.remainInvitation,
    });
  }

  // 5) 赛事奖励发放门票（内部接口，不对外暴露：需接口密钥 x-api-key；eventId 幂等，防重复发奖）
  if (method === 'POST' && pathname === '/api/internal/asset/eventRewardTicket') {
    const key = getApiKey();
    const given = reqApiKeyOf(req, url).header;
    if (key && given !== key) return apiErr(res, 401, '内部接口鉴权失败（需服务端接口密钥）');
    const body = await readBody(req, undefined, res);
    const eventId = String(body.eventId || '').trim().slice(0, 64);
    if (!eventId) return apiErr(res, 400, '缺少 eventId');
    const sid = String(body.storeId || '');
    if (!sid) return apiErr(res, 400, '赛事举办门店 storeId 不能为空');
    if (!isActiveStore(sid)) return apiErr(res, 400, '赛事举办门店不存在或已停用');
    const num = Math.floor(Number(body.rewardTicketNum));
    if (!(num > 0)) return apiErr(res, 400, '奖励门票数须为正整数');
    const ids = Array.from(new Set((Array.isArray(body.userIdList) ? body.userIdList : []).map(String).filter(Boolean)));
    if (!ids.length) return apiErr(res, 400, '获奖用户列表 userIdList 为空');
    const remark = String(body.remark || '').slice(0, 200) || `赛事 ${eventId} 奖励圈门票`;
    const successIds = [], failIds = [];
    ids.forEach(uid => {
      const u = users.find(x => x.id === uid);
      if (!u) { failIds.push(uid); return; }
      // 奖励门票只进「赛事举办门店」，其他门店资产不受影响；eventId 幂等（按用户维度）
      const r = applyAssetChange(u, {
        storeId: sid, assetType: ASSET_TYPE.STORE_TICKET, delta: num,
        bizType: BIZ_TYPE.EVENT_REWARD, bizId: eventId, remark,
        operator: '赛事系统', operatorType: 'system',
      });
      if (r.error) { failIds.push(uid); return; }
      if (!r.duplicate) {
        addUserTransaction(u, {
          type: 'ticket_award', amount: 0, ticketCount: num, storeId: sid,
          assetType: ASSET_TYPE.STORE_TICKET, bizType: BIZ_TYPE.EVENT_REWARD, bizId: eventId, ledgerDone: true,
          desc: `${remark}（${storeNameById(sid)}）`, tournamentId: eventId,
        });
      }
      successIds.push(uid); // 已发放过视为成功（幂等语义）
    });
    saveUsers(); saveAssetRecords(); broadcastAccountUpdated();
    console.log(`[i] 内部赛事奖励发放: event=${eventId} store=${sid} 成功 ${successIds.length} / 失败 ${failIds.length}`);
    return sendApi(res, { success: failIds.length === 0, successCount: successIds.length, failUserIdList: failIds, storeId: sid, rewardTicketNum: num });
  }

  // 6) 后台查看「某用户在某门店」的资产（须校验该门店属于管理员可管理范围）
  if (method === 'GET' && pathname === '/api/admin/asset/userStoreAsset') {
    const me = requireAdmin(req);
    if (!me) return apiErr(res, 401, '请先登录管理后台');
    const u = users.find(x => x.id === url.searchParams.get('userId'));
    if (!u) return apiErr(res, 400, '用户不存在');
    const sid = String(url.searchParams.get('storeId') || '');
    if (!sid) return apiErr(res, 400, '请指定门店 storeId');
    if (!stores.some(s => s.id === sid)) return apiErr(res, 400, '门店不存在');
    if (!canAccessStore(me, sid)) return apiErr(res, 403, '无权查看该门店资产');
    logOperation(me, 'view_user_store_asset', {
      targetUser: { id: u.id, nickname: u.nickname, memberNo: u.memberNo || 0 },
      context: `查看 ${u.nickname} 在「${storeNameById(sid)}」的资产`,
      meta: { userId: u.id, storeId: sid, storeName: storeNameById(sid) }, storeId: sid,
    });
    return sendApi(res, {
      userId: u.id, nickname: u.nickname, storeId: sid, storeName: storeNameById(sid),
      storeBalance: getStoreBalance(u, sid), storeTicket: getStoreTicket(u, sid),
      weekTicket: Number(u.weekTicket) || 0, monthTicket: Number(u.monthlyTickets) || 0,
      invitation: countUnusedInvitations(u), championCard: Number(u.championCards) || 0,
    });
  }
  // 7) 后台资产流水查询（清单命名 adminRecordList）—— 店长自动注入 `本店 OR 全局`，不接受前端 storeId 过滤
  if (method === 'GET' && pathname === '/api/admin/asset/adminRecordList') {
    const me = requireAdmin(req);
    if (!me) return apiErr(res, 401, '请先登录管理后台');
    const sp = url.searchParams;
    const mine = isStoreAdmin(me) ? adminStoreIds(me) : null;
    let rows = mine ? assetRecords.filter(r => !r.storeId || mine.indexOf(r.storeId) >= 0) : assetRecords.slice();
    const uid = sp.get('userId') || ''; if (uid) rows = rows.filter(r => r.userId === uid);
    const at = sp.get('assetType') || ''; if (at) rows = rows.filter(r => r.assetType === at || String(r.assetTypeCode) === String(at));
    const bt = sp.get('bizType') || ''; if (bt) rows = rows.filter(r => r.bizType === bt);
    const from = sp.get('startTime') || sp.get('from') || '', to = sp.get('endTime') || sp.get('to') || '';
    if (from) { const t0 = Date.parse(from); if (!isNaN(t0)) rows = rows.filter(r => Date.parse(r.ts) >= t0); }
    if (to) { const t1 = Date.parse(to); if (!isNaN(t1)) rows = rows.filter(r => Date.parse(r.ts) <= t1); }
    const pageNum = Math.max(1, parseInt(sp.get('pageNum') || sp.get('page') || '1', 10) || 1);
    const pageSize = Math.min(200, Math.max(1, parseInt(sp.get('pageSize') || '50', 10) || 50));
    return sendApi(res, {
      total: rows.length, pageNum, pageSize,
      scope: mine ? { storeIds: mine, isStoreAdmin: true } : { isStoreAdmin: false },
      list: rows.slice((pageNum - 1) * pageSize, pageNum * pageSize).map(ledgerOut),
    });
  }
  // 8) 管理员操作审计日志（清单命名 operationLogList）
  //    分店管理员按安全规范：只看「自己本人」的操作日志；超管看全部
  if (method === 'GET' && pathname === '/api/admin/log/operationLogList') {
    const me = requireAdmin(req);
    if (!me) return apiErr(res, 401, '请先登录管理后台');
    const sp = url.searchParams;
    const isSuper = !!(me.isSuperAdmin || me.role === 'superadmin' || me.role === 'owner');
    let logs = isSuper ? operationLogs : operationLogs.filter(l => l.adminId === me.id);
    const adminUserId = sp.get('adminUserId') || ''; if (adminUserId && isSuper) logs = logs.filter(l => l.adminId === adminUserId);
    const targetUserId = sp.get('targetUserId') || ''; if (targetUserId) logs = logs.filter(l => l.targetUser && l.targetUser.id === targetUserId);
    const targetStoreId = sp.get('targetStoreId') || '';
    if (targetStoreId && isSuper) logs = logs.filter(l => (l.storeId || '') === targetStoreId);
    const operationType = sp.get('operationType') || ''; if (operationType) logs = logs.filter(l => l.action === operationType);
    const from = sp.get('startTime') || '', to = sp.get('endTime') || '';
    if (from) { const t0 = Date.parse(from); if (!isNaN(t0)) logs = logs.filter(l => Date.parse(l.ts) >= t0); }
    if (to) { const t1 = Date.parse(to); if (!isNaN(t1)) logs = logs.filter(l => Date.parse(l.ts) <= t1); }
    const pageNum = Math.max(1, parseInt(sp.get('pageNum') || sp.get('page') || '1', 10) || 1);
    const pageSize = Math.min(200, Math.max(1, parseInt(sp.get('pageSize') || '50', 10) || 50));
    return sendApi(res, {
      total: logs.length, pageNum, pageSize, scope: isSuper ? 'all' : 'self',
      list: logs.slice((pageNum - 1) * pageSize, pageNum * pageSize).map(l => ({
        logId: l.id, adminUserId: l.adminId, adminName: l.adminUsername || '-',
        operationType: l.action, targetStoreId: l.storeId || null, targetUserId: (l.targetUser && l.targetUser.id) || null,
        requestParamJson: l.meta ? JSON.stringify(l.meta) : '', ipAddress: l.ip || '',
        operateResult: 1, remark: l.details || '', createTime: l.ts,
        operatorType: l.operatorType || 'admin', channel: l.channel || '',
      })),
    });
  }
  // 9) 获取管理员可管理门店列表（后台下拉）—— 不返回系统全部门店，防止探测其他门店
  if (method === 'GET' && pathname === '/api/admin/store/myStoreList') {
    const me = requireAdmin(req);
    if (!me) return apiErr(res, 401, '请先登录管理后台');
    const mine = isStoreAdmin(me) ? adminStoreIds(me) : null;
    const list = stores.filter(s => !mine || mine.indexOf(s.id) >= 0)
      .map(s => ({ storeId: s.id, storeName: s.name, status: s.status || 'active', isMain: !!s.isMain }));
    return sendApi(res, list);
  }
  // 10) 分店财务报表：**以资产台账为准**统计（快照仅用于页面展示）
  //     店长自动限定本店；超管可 ?storeId= 选单店（不传=全部）
  //     口径函数 buildStoreFinanceReport / CSV 构造 buildStoreFinanceCsv 在模块级（定时邮件共用）
  if (method === 'GET' && pathname === '/api/admin/report/storeFinanceReport') {
    const me = requireAdmin(req);
    if (!me) return apiErr(res, 401, '请先登录管理后台');
    const sp = url.searchParams;
    // 店长：忽略前端 storeId，强制绑定门店；超管：可选 storeId
    const mine = isStoreAdmin(me) ? adminStoreIds(me) : null;
    let sid = '';
    if (mine) sid = mine[0] || MAIN_STORE_ID;
    else {
      sid = String(sp.get('storeId') || '');
      if (sid && !stores.some(s => s.id === sid)) return apiErr(res, 400, '门店不存在');
    }
    const fromTs = Date.parse(sp.get('startTime') || '') || NaN;
    const toTs = Date.parse(sp.get('endTime') || '') || NaN;
    const reports = buildStoreFinanceReport(sid || '', fromTs, toTs);
    return sendApi(res, sid ? (reports[0] || {}) : { stores: reports, storeCount: reports.length });
  }
  // 11) 报表异步导出：生成 CSV → 返回 taskId → 轮询状态 → 下载（链接 30 分钟过期）
  if (method === 'POST' && pathname === '/api/admin/report/exportStoreFinance') {
    const body = await readBody(req, undefined, res);
    const me = requireAdmin(req);
    if (!me) return apiErr(res, 401, '请先登录管理后台');
    const mine = isStoreAdmin(me) ? adminStoreIds(me) : null;
    let sid = '';
    if (mine) sid = mine[0] || MAIN_STORE_ID;
    else {
      sid = String(body.storeId || '');
      if (sid && !stores.some(s => s.id === sid)) return apiErr(res, 400, '门店不存在');
    }
    const fromTs = Date.parse(body.startTime || '') || NaN;
    const toTs = Date.parse(body.endTime || '') || NaN;
    const reports = buildStoreFinanceReport(sid || '', fromTs, toTs);
    const csv = buildStoreFinanceCsv(reports); // 与定时邮件同一份实现
    const taskId = genId('task');
    const fileName = `分店财务报表_${sid || 'all'}_${new Date().toISOString().slice(0, 10)}.csv`;
    try {
      const dir = path.join(DATA_DIR, 'reports');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, fileName), csv, 'utf8');
    } catch (e) { console.error('[!] 导出报表写入失败: ' + e.message); }
    exportTasks.set(taskId, {
      id: taskId, adminId: me.id, scope: mine ? mine.slice() : null, storeId: sid || '',
      fileName, createdAt: Date.now(), expiresAt: Date.now() + 30 * 60 * 1000, status: 'DONE',
      from: body.startTime || '', to: body.endTime || '',
    });
    // 报表导出属审计范围：记录操作人与筛选条件
    logOperation(me, 'export_store_finance', {
      context: `导出分店财务报表（${sid ? storeNameById(sid) : '全部门店'} · ${body.startTime || '不限'} ~ ${body.endTime || '不限'}）`,
      meta: { taskId, fileName, storeId: sid || '', from: body.startTime || '', to: body.endTime || '' },
      storeId: sid || null,
    });
    return sendApi(res, { taskId, status: 'PROCESSING', fileName });
  }
  // 12) 导出任务状态 + 下载（仅创建者可取；链接 30 分钟过期）
  if (method === 'GET' && pathname === '/api/admin/report/exportTask') {
    const me = requireAdmin(req);
    if (!me) return apiErr(res, 401, '请先登录管理后台');
    const t = exportTasks.get(url.searchParams.get('taskId') || '');
    if (!t) return apiErr(res, 404, '导出任务不存在或已清理');
    if (t.adminId !== me.id && !(me.isSuperAdmin || me.role === 'superadmin' || me.role === 'owner')) {
      return apiErr(res, 403, '无权查看该导出任务');
    }
    const expired = Date.now() > t.expiresAt;
    return sendApi(res, {
      taskId: t.id, status: expired ? 'EXPIRED' : t.status, fileName: t.fileName,
      downloadUrl: (expired || t.status !== 'DONE') ? '' : `/api/admin/report/download?taskId=${encodeURIComponent(t.id)}`,
      expiresAt: new Date(t.expiresAt).toISOString(),
    });
  }
  if (method === 'GET' && pathname === '/api/admin/report/download') {
    const me = requireAdmin(req);
    if (!me) return apiErr(res, 401, '请先登录管理后台');
    const t = exportTasks.get(url.searchParams.get('taskId') || '');
    if (!t) return apiErr(res, 404, '导出任务不存在或已清理');
    const isSuper = !!(me.isSuperAdmin || me.role === 'superadmin' || me.role === 'owner');
    if (t.adminId !== me.id && !isSuper) return apiErr(res, 403, '无权下载该报表');
    if (Date.now() > t.expiresAt) return apiErr(res, 410, '下载链接已过期，请重新导出');
    let buf = null;
    try { buf = fs.readFileSync(path.join(DATA_DIR, 'reports', t.fileName)); } catch (e) { /* 文件缺失按 404 处理 */ }
    if (!buf) return apiErr(res, 404, '报表文件不存在，请重新导出');
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="' + encodeURIComponent(t.fileName) + '"',
      'X-Poker-Build': computeBuildId(),
    });
    res.end(buf);
    return;
  }

  // 13) 门店财务报表邮箱：**店长可自行设置本店**（超管可设任一店）
  //     数据隔离：店长只能配置自己绑定门店；邮件内容只含该门店报表。每次变更写操作审计日志（含改前/改后收件人）。
  if (method === 'GET' && pathname === '/api/admin/store/reportMail') {
    const me = requireAdmin(req);
    if (!me) return apiErr(res, 401, '请先登录管理后台');
    const mine = isStoreAdmin(me) ? adminStoreIds(me) : null;
    let sid = String(url.searchParams.get('storeId') || '');
    if (mine) sid = sid && mine.indexOf(sid) >= 0 ? sid : (mine[0] || MAIN_STORE_ID);
    else if (!sid) sid = MAIN_STORE_ID;
    const s = stores.find(x => x.id === sid);
    if (!s) return apiErr(res, 404, '门店不存在');
    const mail = storeReportMailOf(s);
    const e = serverConfig.email || {};
    return sendApi(res, {
      storeId: s.id, storeName: s.name, mail,
      recipients: parseEmailList(mail.emailTo),
      emailReady: !!(nodemailer && e.enabled && (e.jsonTransport || (e.host && e.user && e.pass))),
      canEdit: canAccessStore(me, s.id),
      stores: mine ? mine.map(id => ({ storeId: id, storeName: storeNameById(id) })) : null,
    });
  }
  if (method === 'POST' && pathname === '/api/admin/store/reportMail') {
    const body = await readBody(req, undefined, res);
    const me = requireAdmin(req);
    if (!me) return apiErr(res, 401, '请先登录管理后台');
    const mine = isStoreAdmin(me) ? adminStoreIds(me) : null;
    let sid = String(body.storeId || '');
    if (mine) {
      if (sid && mine.indexOf(sid) < 0) return apiErr(res, 403, '无权配置该门店的报表邮箱');
      sid = sid || mine[0] || MAIN_STORE_ID;
    } else if (!sid) sid = MAIN_STORE_ID;
    const s = stores.find(x => x.id === sid);
    if (!s) return apiErr(res, 404, '门店不存在');
    if (!canAccessStore(me, sid)) return apiErr(res, 403, '无权配置该门店的报表邮箱');
    const prev = storeReportMailOf(s);
    const emailRaw = String(body.emailTo || '').trim();
    const recipients = parseEmailList(emailRaw);
    if (emailRaw && !recipients.length) return apiErr(res, 400, '收件邮箱格式不正确');
    if (recipients.length > 10) return apiErr(res, 400, '收件邮箱最多 10 个');
    const enabled = !!body.enabled;
    if (enabled && !recipients.length) return apiErr(res, 400, '开启推送前请至少填写一个有效收件邮箱');
    const next = {
      enabled,
      emailTo: recipients.join(','),
      freq: (body.freq === 'weekly' || body.freq === 'monthly') ? body.freq : 'daily',
      hour: Math.min(23, Math.max(0, parseInt(body.hour, 10) || 0)),
      minute: Math.min(59, Math.max(0, parseInt(body.minute, 10) || 0)),
      weekDay: Math.min(7, Math.max(1, parseInt(body.weekDay, 10) || 1)),
      monthDay: Math.min(31, Math.max(1, parseInt(body.monthDay, 10) || 1)),
      lastRunAt: prev.lastRunAt, // 保留上次执行时间，避免改配置后立刻重复发送
    };
    s.reportMail = next;
    saveJSON(STORES_FILE, stores);
    const freqTxt = next.freq === 'weekly' ? '每周' : (next.freq === 'monthly' ? '每月' : '每日');
    logOperation(me, 'update_store_report_mail', {
      context: `设置「${s.name}」财务报表邮箱：${next.enabled ? '开启' : '关闭'}`
        + (recipients.length ? ' → ' + recipients.join('、') : '')
        + `（${freqTxt} ${String(next.hour).padStart(2, '0')}:${String(next.minute).padStart(2, '0')}）`
        + (prev.emailTo && prev.emailTo !== next.emailTo ? `（原：${prev.emailTo}）` : ''),
      meta: { storeId: s.id, enabled: next.enabled, emailTo: next.emailTo, freq: next.freq, hour: next.hour, minute: next.minute, prevEmailTo: prev.emailTo, prevEnabled: prev.enabled },
      storeId: s.id,
    });
    return sendApi(res, { ok: true, storeId: s.id, storeName: s.name, mail: next, recipients });
  }
  // 立即发送一次（便于验证邮箱配置是否可用；只发本店报表）
  if (method === 'POST' && pathname === '/api/admin/store/reportMail/send-now') {
    const body = await readBody(req, undefined, res);
    const me = requireAdmin(req);
    if (!me) return apiErr(res, 401, '请先登录管理后台');
    const mine = isStoreAdmin(me) ? adminStoreIds(me) : null;
    let sid = String(body.storeId || '');
    if (mine) {
      if (sid && mine.indexOf(sid) < 0) return apiErr(res, 403, '无权操作该门店');
      sid = sid || mine[0] || MAIN_STORE_ID;
    } else if (!sid) sid = MAIN_STORE_ID;
    const s = stores.find(x => x.id === sid);
    if (!s) return apiErr(res, 404, '门店不存在');
    if (!canAccessStore(me, sid)) return apiErr(res, 403, '无权操作该门店');
    const now = new Date();
    const fromTs = new Date(now.getFullYear(), now.getMonth(), 1).getTime(); // 本月至今
    const r = await sendStoreFinanceMail(s, { fromTs, rangeLabel: `本月至今（${reportTools.fmtDay(new Date(fromTs).toISOString())} 起）` });
    if (!r.ok) return apiErr(res, 400, r.error || '发送失败');
    logOperation(me, 'send_store_report_mail', {
      context: `立即发送「${s.name}」财务报表邮件 → ${r.tos.join('、')}`,
      meta: { storeId: s.id, to: r.tos, fileName: r.fileName }, storeId: s.id,
    });
    return sendApi(res, { ok: true, to: r.tos, fileName: r.fileName });
  }

  // ── 分层资产：流水查询 / 统一调账 / 消费核销 / 对账 ────────────────────
  // 用户本人资产流水：user_id 一律从 token 解析，不接收前端传入（防越权查看他人资产）
  if (method === 'GET' && pathname === '/api/asset/records') {
    const me = findUserByToken(url.searchParams.get('token'));
    if (!me) return sendJSON(res, 401, { error: '请先登录' });
    const sp = url.searchParams;
    const page = Math.max(1, parseInt(sp.get('page') || '1', 10) || 1);
    const pageSize = Math.min(100, Math.max(1, parseInt(sp.get('pageSize') || '20', 10) || 20));
    const sid = sp.get('storeId') || '';
    const at = sp.get('assetType') || '';
    let rows = assetRecords.filter(r => r.userId === me.id);
    if (sid) rows = rows.filter(r => r.storeId === sid);
    if (at) rows = rows.filter(r => r.assetType === at || String(r.assetTypeCode) === String(at));
    return sendJSON(res, 200, { ok: true, total: rows.length, page, pageSize, list: rows.slice((page - 1) * pageSize, page * pageSize) });
  }

  // 管理后台资产流水：店长行级权限 = 本店隔离资产流水 + 全局资产流水（store_id 为空）；超管无过滤
  if (method === 'GET' && pathname === '/api/admin/asset/records') {
    const me = requireAdmin(req);
    if (!me) return sendJSON(res, 401, { error: '请先登录管理后台' });
    const sp = url.searchParams;
    const page = Math.max(1, parseInt(sp.get('page') || '1', 10) || 1);
    const pageSize = Math.min(200, Math.max(1, parseInt(sp.get('pageSize') || '50', 10) || 50));
    const mine = isStoreAdmin(me) ? adminStoreIds(me) : null;
    let rows = mine ? assetRecords.filter(r => !r.storeId || mine.indexOf(r.storeId) >= 0) : assetRecords.slice();
    const uid = sp.get('userId') || ''; if (uid) rows = rows.filter(r => r.userId === uid);
    const at = sp.get('assetType') || ''; if (at) rows = rows.filter(r => r.assetType === at || String(r.assetTypeCode) === String(at));
    const bt = sp.get('bizType') || ''; if (bt) rows = rows.filter(r => r.bizType === bt);
    const from = sp.get('from') || '', to = sp.get('to') || '';
    if (from) { const t0 = Date.parse(from); if (!isNaN(t0)) rows = rows.filter(r => Date.parse(r.ts) >= t0); }
    if (to) { const t1 = Date.parse(to); if (!isNaN(t1)) rows = rows.filter(r => Date.parse(r.ts) <= t1); }
    const sum = rows.reduce((a, r) => { if (r.changeAmount > 0) a.inflow += r.changeAmount; else a.outflow += r.changeAmount; return a; }, { inflow: 0, outflow: 0 });
    return sendJSON(res, 200, {
      ok: true, total: rows.length, page, pageSize,
      scope: mine ? { storeIds: mine, isStoreAdmin: true } : { isStoreAdmin: false },
      summary: { records: rows.length, inflow: Math.round(sum.inflow * 100) / 100, outflow: Math.round(sum.outflow * 100) / 100, net: Math.round((sum.inflow + sum.outflow) * 100) / 100 },
      list: rows.slice((page - 1) * pageSize, page * pageSize),
    });
  }

  // 后台手动调账（最高危）：超管二次身份验证 → 门店行权限校验 → 备注必填 → 幂等 → 台账 + 用户流水 + 审计日志
  // 路径别名：/api/admin/asset/manualAdjust 为需求文档「关键接口清单」命名，语义与 /adjust 完全一致
  if (method === 'POST' && (pathname === '/api/admin/asset/adjust' || pathname === '/api/admin/asset/manualAdjust')) {
    const body = await readBody(req, undefined, res);
    const me = requireAdmin(req);
    if (!me) return sendJSON(res, 401, { error: '请先登录管理后台' });
    const user = users.find(u => u.id === body.userId);
    if (!user) return sendJSON(res, 400, { error: '用户不存在' });
    const remark = String(body.remark || '').trim().slice(0, 200);
    if (!remark) return sendJSON(res, 400, { error: '请填写调账说明（必填）' });
    const assetType = assetTypeFromInput(body.assetType);
    if (!assetType) return sendJSON(res, 400, { error: '资产类型无效（1 门店余额 / 2 门店门票 / 3 周票 / 4 月票 / 5 邀请函 / 6 冠军卡）' });
    const delta = Math.round((Number(body.changeAmount) || 0) * 100) / 100;
    if (!delta) return sendJSON(res, 400, { error: '变动数值不能为 0' });
    let _store = null;
    if (isStoreAssetType(assetType)) {
      // 门店资产：必须传门店，且必须在管理员可管理范围内（防止越权改别家门店资产）
      _store = resolveStoreIdStrict(me, body.storeId);
      if (!_store) return sendJSON(res, 400, { error: '门店不存在或已停用' });
      if (!canAccessStore(me, _store)) return sendJSON(res, 403, { error: '无权操作该门店资产' });
    }
    // 特权票据校验放在全部入参校验之后：仅当操作真正要执行时才焚毁一次性验证（与新增管理员同规则）
    const g = gateSuperTicket(req, me, body);
    if (!g.ok) return sendJSON(res, 403, { ok: false, needSuperAuth: true, error: g.error || '资产调账需超级管理员身份验证' });
    const bizId = String(body.bizId || genId('adj'));
    const r = applyAssetChange(user, {
      storeId: _store, assetType, delta,
      bizType: BIZ_TYPE.MANUAL, bizId, remark,
      operator: me.username, operatorType: 'admin',
    });
    if (r.error) return sendJSON(res, 400, { error: r.error });
    if (r.duplicate) return sendJSON(res, 200, { ok: true, success: true, duplicate: true, user: adminScopedUser(me, user) });
    // 用户可见流水（台账已由 applyAssetChange 落账，此处跳过推导）
    addUserTransaction(user, {
      type: 'manual_adjust',
      amount: assetType === ASSET_TYPE.STORE_BALANCE ? delta : 0,
      ticketCount: assetType === ASSET_TYPE.STORE_BALANCE ? 0 : delta,
      storeId: _store || MAIN_STORE_ID, assetType, ledgerDone: true,
      desc: `人工调账 ${delta > 0 ? '+' : ''}${delta} ${assetTypeLabel(assetType)}（${remark}）`,
      operator: me.username,
    });
    saveUsers(); saveAssetRecords(); broadcastAccountUpdated();
    logOperation(me, 'manual_adjust_asset', {
      targetUser: { id: user.id, nickname: user.nickname, memberNo: user.memberNo || 0 },
      context: `人工调账 ${delta > 0 ? '+' : ''}${delta} ${assetTypeLabel(assetType)}（${remark}）`,
      meta: { assetType, assetTypeCode: assetTypeCode(assetType), changeAmount: delta, storeId: _store, remark, balanceAfter: readAssetValue(user, _store, assetType) },
      storeId: _store,
    });
    return sendJSON(res, 200, { ok: true, success: true, recordId: r.recordId || null, user: adminScopedUser(me, user), storeId: _store, assetType: assetTypeCode(assetType), assetTypeKey: assetType, changeAmount: delta });
  }

  // 消费核销（前台 POS / 用户端）：固定优先级扣减 —— 门店余额 → 门店门票 → 周票 → 月票 → 邀请函
  // 鉴权：管理员（需本店权限，可指定 userId）或用户本人（userId 只从 token 解析）；bizNo 幂等防重复核销
  // 实际扣减逻辑在 performConsume（与 /api/user/consume/verify 同一实现，杜绝两套规则漂移）
  if (method === 'POST' && pathname === '/api/consume/verify') {
    const body = await readBody(req, undefined, res);
    const admin = requireAdmin(req);
    let user = null;
    const storeId = String(body.storeId || '');
    const _st = storeId || MAIN_STORE_ID;
    let actor = '系统', opType = 'system';
    if (admin) {
      user = users.find(u => u.id === body.userId) || null;
      if (!user) return sendJSON(res, 400, { error: '用户不存在' });
      if (!isActiveStore(_st)) return sendJSON(res, 400, { error: '门店不存在或已停用' });
      if (!canAccessStore(admin, _st)) return sendJSON(res, 403, { error: '无权操作该门店' });
      actor = admin.username; opType = 'admin';
    } else {
      user = findUserByToken(body.token || url.searchParams.get('token'));
      if (!user) return sendJSON(res, 401, { error: '请先登录' });
      if (!isActiveStore(_st)) return sendJSON(res, 400, { error: '门店不存在或已停用' });
      actor = '用户自助'; opType = 'user';
    }
    const r = performConsume(user, {
      storeId: _st, consumeCount: body.consumeCount, bizNo: body.bizNo,
      remark: body.consumeRemark, actor, operatorType: opType, admin: admin || null,
    });
    if (r.error) return sendJSON(res, r.status || 400, { ok: false, duplicate: !!r.duplicate, error: r.error });
    if (admin) {
      logOperation(admin, 'consume_verify', {
        targetUser: { id: user.id, nickname: user.nickname, memberNo: user.memberNo || 0 },
        context: `消费核销 ${r.consumeCount}（${storeNameById(_st)} · 单号 ${r.bizNo}）`,
        meta: { bizNo: r.bizNo, consumeCount: r.consumeCount, detail: r.consumeDetail, storeId: _st },
        storeId: _st,
      });
    }
    return sendJSON(res, 200, Object.assign({ ok: true, success: true }, r));
  }

  // 对账校验：以台账为准核对资产快照（期初 = 快照 − 台账净额；期初为负 = 台账缺失/异常，需人工排查）
  if (method === 'GET' && pathname === '/api/admin/asset/reconcile') {
    const me = requireAdmin(req);
    if (!me) return sendJSON(res, 401, { error: '请先登录管理后台' });
    const uid = url.searchParams.get('userId') || '';
    const mine = isStoreAdmin(me) ? adminStoreIds(me) : null;
    const scopeStores = mine || stores.map(s => s.id);
    const items = [];
    users.filter(u => !uid || u.id === uid).forEach(u => {
      scopeStores.forEach(sid => {
        [ASSET_TYPE.STORE_BALANCE, ASSET_TYPE.STORE_TICKET].forEach(at => {
          const rec = assetRecords.filter(r => r.userId === u.id && r.assetType === at && r.storeId === sid);
          if (!rec.length) return;
          const net = Math.round(rec.reduce((a, r) => a + r.changeAmount, 0) * 100) / 100;
          const snap = readAssetValue(u, sid, at);
          const baseline = Math.round((snap - net) * 100) / 100;
          items.push({ userId: u.id, userNickname: u.nickname, storeId: sid, storeName: storeNameById(sid), assetType: at, assetTypeCode: assetTypeCode(at), snapshot: snap, ledgerNet: net, ledgerCount: rec.length, baseline, suspect: baseline < -0.001 });
        });
      });
      [ASSET_TYPE.GLOBAL_WEEK_TICKET, ASSET_TYPE.GLOBAL_MONTH_TICKET, ASSET_TYPE.GLOBAL_CHAMPION_CARD, ASSET_TYPE.GLOBAL_INVITATION].forEach(at => {
        const rec = assetRecords.filter(r => r.userId === u.id && r.assetType === at);
        if (!rec.length) return;
        const net = Math.round(rec.reduce((a, r) => a + r.changeAmount, 0) * 100) / 100;
        const snap = readAssetValue(u, null, at);
        const baseline = Math.round((snap - net) * 100) / 100;
        items.push({ userId: u.id, userNickname: u.nickname, storeId: null, storeName: '', assetType: at, assetTypeCode: assetTypeCode(at), snapshot: snap, ledgerNet: net, ledgerCount: rec.length, baseline, suspect: baseline < -0.001 });
      });
    });
    const suspects = items.filter(x => x.suspect);
    return sendJSON(res, 200, { ok: true, checked: items.length, suspectCount: suspects.length, suspects, rows: items.slice(0, 1000) });
  }

  // 门店（分店）管理 -------
  // 门店列表：超管看全部门店；店长仅看其绑定门店（含门店维度经营概览，分店财务独立）
  if (method === 'GET' && pathname === '/api/admin/stores') {
    const me = requireAdmin(req);
    if (!me) return sendJSON(res, 401, { error: '请先登录管理后台' });
    const mine = isStoreAdmin(me) ? adminStoreIds(me) : null;
    const _orders = rechargeOrders() || [];
    const list = stores
      .filter(s => !mine || mine.indexOf(s.id) >= 0)
      .map(s => {
        const paid = _orders.filter(o => o.status === 'paid' && (o.storeId || MAIN_STORE_ID) === s.id);
        return {
          id: s.id, name: s.name, status: s.status || 'active', isMain: !!s.isMain,
          financeAccountId: s.financeAccountId || ('FIN-' + s.id),
          createdAt: s.createdAt || '',
          // 门店会员数：按「在本门店有过消费 / 资产变动」统计（只要在本店产生过流水就算一个会员），
          // 不再按「当前余额 / 门票是否非零」统计（余额花光 / 门票用完的用户仍是该店会员）
          memberCount: users.filter(u => {
            const hasAsset = !!(u.storeAssets && u.storeAssets[s.id]);
            const hasTx = (u.transactions || []).some(t => (t.storeId === s.id) || (t.viaStoreId === s.id));
            return hasAsset || hasTx;
          }).length,
          totalBalance: Math.round(users.reduce((a, u) => a + getStoreBalance(u, s.id), 0) * 100) / 100,
          totalTickets: users.reduce((a, u) => a + getStoreTicket(u, s.id), 0),
          localMemberCount: (localFlow.members || []).filter(m => (m.storeId || MAIN_STORE_ID) === s.id).length,
          paidOrders: paid.length,
          orderRevenue: Math.round(paid.reduce((a, o) => a + (Number(o.amount) || 0), 0) * 100) / 100,
          tournamentCount: tournaments.filter(t => (t.storeId || MAIN_STORE_ID) === s.id).length,
        };
      });
    return sendJSON(res, 200, {
      ok: true, stores: list,
      canManage: !!(me.isSuperAdmin || me.role === 'superadmin' || me.role === 'owner'),
      scope: isStoreAdmin(me) ? { storeIds: adminStoreIds(me), isStoreAdmin: true } : { isStoreAdmin: false },
    });
  }
  // 新增 / 更新门店（仅超管）。body.id 存在=更新（改名 / 停用启用）；否则新增。
  if (method === 'POST' && pathname === '/api/admin/stores') {
    const body = await readBody(req, undefined, res);
    const me = requireAdmin(req);
    if (!(me && (me.isSuperAdmin || me.role === 'superadmin' || me.role === 'owner'))) {
      return sendJSON(res, 403, { error: '仅超级管理员可管理门店' });
    }
    const name = String(body.name || '').trim().slice(0, 40);
    if (!name) return sendJSON(res, 400, { error: '请填写门店名称' });
    const id = String(body.id || '').trim();
    if (id) {
      const s = stores.find(x => x.id === id);
      if (!s) return sendJSON(res, 404, { error: '门店不存在' });
      if (s.isMain && body.status === 'disabled') return sendJSON(res, 400, { error: '主店不可停用' });
      s.name = name;
      if (body.status === 'active' || body.status === 'disabled') s.status = body.status;
      saveJSON(STORES_FILE, stores);
      logOperation(me, 'update_store', { context: `更新门店「${name}」（${id}）`, meta: { storeId: id, status: s.status }, storeId: id });
      return sendJSON(res, 200, { ok: true, store: s });
    }
    const sid = genId('st');
    const s = { id: sid, name, financeAccountId: 'FIN-' + sid, status: 'active', isMain: false, createdAt: new Date().toISOString() };
    stores.push(s);
    saveJSON(STORES_FILE, stores);
    logOperation(me, 'add_store', { context: `新增门店「${name}」（${sid}）`, meta: { storeId: sid }, storeId: sid });
    return sendJSON(res, 200, { ok: true, store: s });
  }

  // 客户端本地型操作的审计落库（开始/暂停/结束/删除比赛等由客户端回传），按真实源 IP 记录
  if (method === 'POST' && pathname === '/api/admin/client-op-log') {
    const me = requireAdmin(req);
    if (!me) return sendJSON(res, 401, { error: '请先登录管理后台' });
    const b = await readBody(req, undefined, res);
    const action = String(b.action || 'client_op').trim().slice(0, 40) || 'client_op';
    const context = String(b.context || '').trim().slice(0, 500);
    const targetName = String(b.targetName || '').trim().slice(0, 80);
    logOperation(me, action, {
      context,
      targetUser: null,
      meta: { source: b.source || 'client', clientName: b.clientName || '', targetName, storeId: b.storeId || null },
      // 店长回传的比赛操作强制归属其本店（门店隔离审计）
      storeId: isStoreAdmin(me) ? (adminStoreIds(me)[0] || MAIN_STORE_ID) : (b.storeId || null),
    });
    return sendJSON(res, 200, { ok: true });
  }

  // 管理员管理（多管理员） -------
  if (method === 'GET' && pathname === '/api/admin/list') {
    return sendJSON(res, 200, { ok: true, admins: admins.map(publicAdmin) });
  }

  if (method === 'GET' && pathname === '/api/admin/user-stats') {
    // 工具：判断时间戳是否落入窗口
    const inWindow = (ts, start, end) => {
      if (!ts) return false;
      const t = new Date(ts).getTime();
      if (isNaN(t)) return false;
      return t >= start && t < end;
    };
    // 各窗口起始时刻（相对当前时刻）
    const now = Date.now();
    const DAY = 86400000;
    const startOfDay = (offset = 0) => {
      const d = new Date(now - offset * DAY);
      d.setHours(0, 0, 0, 0);
      return d.getTime();
    };
    const startOfWeek = startOfDay(0) - ((new Date(now).getDay() + 6) % 7) * DAY; // 周一 00:00
    const startOfMonth = (() => { const d = new Date(now); d.setDate(1); d.setHours(0, 0, 0, 0); return d.getTime(); })();
    const startOfQuarter = (() => {
      const d = new Date(now);
      const q = Math.floor(d.getMonth() / 3) * 3;
      d.setMonth(q, 1); d.setHours(0, 0, 0, 0); return d.getTime();
    })();
    const startOfYear = (() => { const d = new Date(now); d.setMonth(0, 1); d.setHours(0, 0, 0, 0); return d.getTime(); })();
    const windows = {
      today:   { start: startOfDay(0),     end: now },
      week:    { start: startOfWeek,       end: now },
      month:   { start: startOfMonth,      end: now },
      quarter: { start: startOfQuarter,    end: now },
      year:    { start: startOfYear,       end: now },
      total:   { start: 0,                 end: now },
    };
    // 统计用户（不含已禁用账号，避免污染指标；如需统计全量请去掉过滤）
    const enabledUsers = users.filter(u => !u.disabled);
    const stats = {};
    for (const key of Object.keys(windows)) {
      const { start, end } = windows[key];
      const newUsers = enabledUsers.filter(u => inWindow(u.createdAt, start, end)).length;
      // 活跃用户：以最后登录时间为准（30 天内有登录即视为活跃；总览窗口取「窗口内最后登录」）
      const activeUsers = enabledUsers.filter(u => {
        const ts = u.lastLoginAt || u.createdAt;
        if (key === 'total') return !!ts;
        return inWindow(ts, start, end);
      }).length;
      stats[key] = { newUsers, activeUsers, total: enabledUsers.length };
    }
    // 汇总：总用户 / 已禁用 / 已验证邮箱 / 启用通知
    const summary = {
      totalUsers: users.length,
      enabledUsers: enabledUsers.length,
      disabledUsers: users.length - enabledUsers.length,
      emailVerifiedUsers: users.filter(u => u.emailVerified).length,
      notifyEnabledUsers: users.filter(u => u.emailNotify && (u.emailNotify.balanceConsume || (u.emailNotify.subscribeFreq && u.emailNotify.subscribeFreq !== 'none'))).length,
    };
    return sendJSON(res, 200, { ok: true, stats, summary, serverTime: new Date().toISOString() });
  }

  if (method === 'POST' && pathname === '/api/admin/add') {
    const body = await readBody(req, undefined, res);
    const me = requireAdmin(req);
    if (!me.isSuperAdmin && me.role !== 'superadmin' && me.role !== 'owner') {
      return sendJSON(res, 403, { error: '仅超级管理员可新增管理员' });
    }
    const username = String(body.username || '').trim();
    const password = String(body.password || '');
    if (username.length < 2) return sendJSON(res, 400, { error: '管理员用户名至少 2 个字符' });
    if (password.length < 6) return sendJSON(res, 400, { error: '管理员密码至少 6 位' });
    if (admins.some(a => String(a.username).trim() === username)) {
      return sendJSON(res, 400, { error: '该用户名已存在' });
    }
    const phone = normalizeAdminPhone(body.phone);
    const phoneErr = adminPhoneErr(phone);
    if (phoneErr) return sendJSON(res, 400, { error: phoneErr });
    const conflict = adminPhoneConflict(phone);
    if (conflict) return sendJSON(res, 400, { error: conflict });
    const email = String(body.email || '').trim().toLowerCase();
    if (email) {
      if (!isValidEmail(email)) return sendJSON(res, 400, { error: '邮箱格式不正确' });
      if (admins.some(x => x.email && x.email.toLowerCase() === email)) return sendJSON(res, 400, { error: '该邮箱已被其他管理员绑定，请更换' });
      if (findUserByEmail(email)) return sendJSON(res, 400, { error: '该邮箱已被选手账号绑定，请更换' });
    }
    // 特权票据校验放在全部入参校验之后：仅当操作真正要执行时才焚毁票据，
    // 避免「用户名过短」之类的校验失败白白消耗一次性验证（用户无需反复收码）
    const g = gateSuperTicket(req, me, body);
    if (!g.ok) return sendJSON(res, 403, { ok: false, needSuperAuth: true, error: g.error });
    const role = body.role === 'superadmin' ? 'superadmin' : (body.role === 'storeadmin' ? 'storeadmin' : 'admin');
    const a = {
      id: genId('a'),
      username,
      passwordHash: hashPassword(password),
      token: null,
      role,
      isSuperAdmin: role === 'superadmin',
      createdAt: new Date().toISOString(),
    };
    if (role === 'storeadmin') {
      // 门店管理员必须绑定至少一个存在的门店
      const ids = Array.isArray(body.storeIds) ? body.storeIds.map(String).filter(Boolean) : [];
      const valid = ids.filter(id => stores.some(s => s.id === id));
      if (!valid.length) return sendJSON(res, 400, { error: '门店管理员必须绑定至少一个有效门店' });
      a.storeIds = valid;
    }
    if (phone) a.phone = phone;
    if (email) { a.email = email; a.emailVerified = false; }
    admins.push(a);
    saveAdmin();
    const _storeLabel = role === 'storeadmin' ? '门店' : '';
    const _storeTxt = role === 'storeadmin' ? `（管理门店：${(a.storeIds || []).map(storeNameById).filter(Boolean).join('、') || '未绑定'}）` : '';
    logOperation(me, 'add_admin', { targetUser: { id: a.id, nickname: a.username }, context: `新增${role === 'superadmin' ? '超级' : _storeLabel}管理员「${a.username}」${phone ? `（绑定手机号 ${phone}）` : ''}${email ? `（预填邮箱 ${email}，待验证）` : ''}${_storeTxt}`, storeId: role === 'storeadmin' ? (a.storeIds || [])[0] || null : null });
    console.log(`[i] 新增管理员: ${username} (${role})${phone ? `，绑定手机号 ${phone}` : ''}${email ? `，预填邮箱 ${email}` : ''}${_storeTxt}`);
    return sendJSON(res, 200, { ok: true, admin: publicAdmin(a) });
  }

  // 调整管理员角色 / 门店绑定（仅超管）：普通管理员 <-> 门店管理员（可多门店）
  if (method === 'POST' && pathname === '/api/admin/set-role') {
    const body = await readBody(req, undefined, res);
    const me = requireAdmin(req);
    if (!(me && (me.isSuperAdmin || me.role === 'superadmin' || me.role === 'owner'))) {
      return sendJSON(res, 403, { error: '仅超级管理员可调整管理员角色' });
    }
    const target = admins.find(a => a.id === body.adminId) || admins.find(a => String(a.username).trim() === String(body.username || '').trim());
    if (!target) return sendJSON(res, 404, { error: '管理员不存在' });
    if (target.isSuperAdmin || target.role === 'superadmin' || target.role === 'owner') {
      return sendJSON(res, 400, { error: '超级管理员角色不可修改' });
    }
    const role = body.role === 'storeadmin' ? 'storeadmin' : 'admin';
    if (role === 'storeadmin') {
      const ids = Array.isArray(body.storeIds) ? body.storeIds.map(String).filter(Boolean) : [];
      const valid = ids.filter(id => stores.some(s => s.id === id));
      if (!valid.length) return sendJSON(res, 400, { error: '门店管理员必须绑定至少一个有效门店' });
      target.role = 'storeadmin';
      target.storeIds = valid;
    } else {
      target.role = 'admin';
      delete target.storeIds;
    }
    saveAdmin();
    logOperation(me, 'set_admin_role', {
      targetUser: { id: target.id, nickname: target.username },
      context: `调整管理员「${target.username}」角色为${role === 'storeadmin' ? '门店管理员（' + (target.storeIds || []).map(storeNameById).join('、') + '）' : '普通管理员'}`,
      storeId: role === 'storeadmin' ? (target.storeIds || [])[0] || null : null,
    });
    return sendJSON(res, 200, { ok: true, admin: publicAdmin(target) });
  }

  if (method === 'POST' && pathname === '/api/admin/remove') {
    const body = await readBody(req, undefined, res);
    const me = requireAdmin(req);
    const target = admins.find(a => a.id === body.adminId) || admins.find(a => String(a.username).trim() === String(body.username || '').trim());
    if (!target) return sendJSON(res, 400, { error: '管理员不存在' });
    if (target.id === me.id) return sendJSON(res, 400, { error: '不能删除当前登录的管理员' });
    if (target.isSuperAdmin || target.role === 'superadmin' || target.role === 'owner') {
      return sendJSON(res, 403, { error: '超级管理员不能被删除' });
    }
    if (!me.isSuperAdmin && me.role !== 'superadmin' && me.role !== 'owner') {
      return sendJSON(res, 403, { error: '仅超级管理员可删除管理员' });
    }
    admins = admins.filter(a => a.id !== target.id);
    saveAdmin();
    logOperation(me, 'remove_admin', { targetUser: { id: target.id, nickname: target.username }, context: `删除管理员「${target.username}」` });
    console.log(`[i] 删除管理员: ${target.username}`);
    return sendJSON(res, 200, { ok: true });
  }

  if (method === 'POST' && pathname === '/api/admin/change-password') {
    const body = await readBody(req, undefined, res);
    const me = requireAdmin(req);
    // 优先按 username 匹配目标（前端按用户名操作）；其次 adminId；最后默认本人
    const target = admins.find(a => String(a.username).trim() === String(body.username || '').trim())
      || admins.find(a => a.id === body.adminId)
      || admins.find(a => a.id === me.id);
    if (!target) return sendJSON(res, 400, { error: '管理员不存在' });
    if (target.id !== me.id && !me.isSuperAdmin && me.role !== 'superadmin' && me.role !== 'owner') {
      return sendJSON(res, 403, { error: '仅可修改自己的密码' });
    }
    const np = String(body.newPassword || body.password || '');
    if (np.length < 6) return sendJSON(res, 400, { error: '新密码至少 6 位' });
    target.passwordHash = hashPassword(np);
    if (target.id === me.id) target.token = genToken(); // 改自己密码后刷新会话
    else target.token = null; // 他人重置密码 → 该管理员强制重新登录
    saveAdmin();
    logOperation(me, 'change_password', {
      targetUser: { id: target.id, nickname: target.username },
      context: `${target.id === me.id ? '修改自己的密码' : `重置管理员「${target.username}」的密码`}`,
    });
    console.log(`[i] 管理员密码已修改: ${target.username}`);
    return sendJSON(res, 200, { ok: true, token: target.id === me.id ? target.token : undefined });
  }


  // 管理员换绑第一步（通用）：验证「当前已绑定渠道」的身份 → 签发一次性票据（与选手端同一套票据）
  if (method === 'POST' && pathname === '/api/admin/verify-identity') {
    const body = await readBody(req, undefined, res);
    const me = requireAdmin(req);
    if (!me) return sendJSON(res, 401, { error: '请先登录后再操作' });
    const target = admins.find(a => a.id === body.adminId)
      || admins.find(a => String(a.username).trim() === String(body.username || '').trim())
      || admins.find(a => a.id === me.id);
    if (!target) return sendJSON(res, 400, { error: '管理员不存在' });
    if (target.id !== me.id && !me.isSuperAdmin && me.role !== 'superadmin' && me.role !== 'owner') {
      return sendJSON(res, 403, { error: '仅超级管理员可为他人换绑' });
    }
    const field = body.target === 'phone' ? 'phone' : 'email';
    const cur = field === 'phone' ? (target.phone || '') : (target.email || '');
    let via = body.via === 'phone' ? 'phone' : (body.via === 'email' ? 'email' : field);
    const boundOf = c => (c === 'phone' ? (target.phone || '') : (target.email || ''));
    if (!boundOf(via)) {
      const other = field === 'phone' ? 'email' : 'phone';
      if (!boundOf(other)) return sendJSON(res, 400, { error: '该管理员尚未绑定邮箱与手机号，无需身份验证' });
      via = other;
    }
    const bound = boundOf(via);
    const code = String(body.code || '').trim();
    if (!code) return sendJSON(res, 400, { error: `请输入${channelLabel(via)}收到的验证码` });
    // 同渠道 → admin-bind-old；跨渠道（互补）→ 管理员专属的跨渠道用途
    const purpose = via === field
      ? 'admin-bind-old'
      : (via === 'phone' ? 'admin-verify-for-email' : 'admin-verify-for-phone');
    const cv = verifyChannelCode(via, bound, code, purpose);
    if (!cv.ok) return sendJSON(res, 400, { error: cv.error });
    consumeChannelCode(via, bound);
    const changeTicket = issueChangeTicket('admin', target.id, field, cur, via);
    console.log(`[i] 管理员换绑身份验证通过: ${target.username}（用${channelLabel(via)}验证，准备更换${channelLabel(field)}）`);
    return sendJSON(res, 200, {
      ok: true, changeTicket, expiresIn: IDENTITY_TICKET_TTL / 1000,
      target: field, via, boundMasked: maskedOf(via, target),
      current: { email: maskEmail(target.email), phone: maskPhone(target.phone) },
    });
  }

  // —— 超级管理员敏感操作「二次身份验证」三件套（复用通道验证码 + 一次性特权票据）——
  // 状态：当前管理员是否超管、已绑定哪些渠道（前端据此决定用邮箱还是手机验证码）
  if (method === 'GET' && pathname === '/api/admin/super-auth/status') {
    const me = requireAdmin(req);
    if (!me) return sendJSON(res, 401, { error: '请先登录管理后台' });
    // channels = 「入口」是否给出（只看该渠道是否已绑定，与「更换邮箱 / 更换手机号」同一口径）；
    // ready    = 「服务」是否就绪（邮箱需 SMTP、手机需短信服务），决定此刻能否真正发出验证码。
    // 二者分开后，短信尚未配置时手机验证入口依然存在，只是附带原因提示，流程不会被整段隐藏。
    return sendJSON(res, 200, {
      ok: true,
      isSuper: !!me.isSuperAdmin,
      channels: { email: !!me.email, phone: !!me.phone },
      ready: { email: isEmailReady(), phone: isSmsReady() },
      emailMasked: maskEmail(me.email),
      phoneMasked: maskPhone(me.phone),
      emailHint: superAuthChannelHint('email', me),
      phoneHint: superAuthChannelHint('phone', me),
      hint: '清空数据 / 查看或轮换 API 密钥 / 新增管理员 / 本机数据导入导出 / 功能开关类配置（关闭或改参数） 前，需通过邮箱或手机验证码完成超管身份验证',
    });
  }
  // 发码：服务端取「当前超管已绑定」的邮箱 / 手机号，杜绝客户端伪造收件人
  if (method === 'POST' && pathname === '/api/admin/super-auth/send-code') {
    const body = await readBody(req, undefined, res);
    const me = requireAdmin(req);
    if (!me) return sendJSON(res, 401, { error: '请先登录管理后台' });
    if (!me.isSuperAdmin) return sendJSON(res, 403, { error: '仅超级管理员可执行此操作' });
    const via = body.via === 'phone' ? 'phone' : 'email';
    const account = via === 'phone' ? me.phone : me.email;
    if (!account) return sendJSON(res, 400, { error: `当前管理员未绑定${channelLabel(via)}，无法用${channelLabel(via)}验证，请改用其他渠道或先到「管理员设置」绑定` });
    if (!isChannelReady(via)) {
      const hint = superAuthChannelHint(via, me);
      return sendJSON(res, 400, { error: hint || (via === 'phone' ? '短信服务未配置，无法发送手机验证码' : '邮件服务未配置，无法发送邮箱验证码') });
    }
    const r = await issueChannelCode(via, account, 'super-privilege');
    if (!r.ok) return sendJSON(res, 400, { error: r.error });
    return sendJSON(res, 200, { ok: true, mock: !!r.mock, masked: maskedOf(via, me) });
  }
  // 验证：校验通过后签发「一次性特权票据」，后续敏感操作凭此票据放行（用后即焚）
  if (method === 'POST' && pathname === '/api/admin/super-auth/verify') {
    const body = await readBody(req, undefined, res);
    const me = requireAdmin(req);
    if (!me) return sendJSON(res, 401, { error: '请先登录管理后台' });
    if (!me.isSuperAdmin) return sendJSON(res, 403, { error: '仅超级管理员可执行此操作' });
    const via = body.via === 'phone' ? 'phone' : 'email';
    const account = via === 'phone' ? me.phone : me.email;
    if (!account) return sendJSON(res, 400, { error: `当前管理员未绑定${channelLabel(via)}` });
    const code = String(body.code || '').trim();
    if (!code) return sendJSON(res, 400, { error: `请输入${channelLabel(via)}收到的验证码` });
    const cv = verifyChannelCode(via, account, code, 'super-privilege');
    if (!cv.ok) return sendJSON(res, 400, { error: cv.error });
    consumeChannelCode(via, account);
    const superTicket = issueSuperTicket(me.id, via);
    console.log(`[i] 超级管理员身份验证通过: ${me.username}（用${channelLabel(via)}验证）`);
    return sendJSON(res, 200, { ok: true, superTicket, via, expiresIn: SUPER_TICKET_TTL / 1000 });
  }

  if (method === 'POST' && pathname === '/api/admin/bind-phone') {
    const body = await readBody(req, undefined, res);
    const me = requireAdmin(req);
    const target = admins.find(a => a.id === body.adminId)
      || admins.find(a => String(a.username).trim() === String(body.username || '').trim())
      || admins.find(a => a.id === me.id);
    if (!target) return sendJSON(res, 400, { error: '管理员不存在' });
    if (target.id !== me.id && !me.isSuperAdmin && me.role !== 'superadmin' && me.role !== 'owner') {
      return sendJSON(res, 403, { error: '仅超级管理员可为他人绑定/解绑手机号' });
    }
    const phone = normalizeAdminPhone(body.phone);
    const phoneErr = adminPhoneErr(phone);
    if (phoneErr) return sendJSON(res, 400, { error: phoneErr });
    if (phone) {
      const conflict = adminPhoneConflict(phone, target.id);
      if (conflict) return sendJSON(res, 400, { error: conflict });
    }
    // 短信服务就绪时强制验证码（与邮箱一致）；未就绪时自动放宽，避免后台改不了手机号。
    // 绑定/更换手机号的验证按「短信服务就绪」，不受登录注册总开关限制
    const smsReady = isSmsReady();
    const code = String(body.code || '').trim();
    const replacing = !!(target.phone && phone && target.phone !== phone);
    if (smsReady) {
      if (!code) return sendJSON(res, 400, { error: phone ? '请输入新手机号收到的验证码' : '请输入当前手机号收到的验证码' });
      const purpose = phone ? 'admin-bind' : 'admin-unbind';
      const cv = verifyPhoneCode(phone || target.phone || '', code, purpose);
      if (!cv.ok) return sendJSON(res, 400, { error: cv.error });
      // 更换手机号：必须先完成「当前手机号 / 已绑定邮箱」的身份验证拿到一次性票据
      if (replacing) {
        const tv = verifyChangeTicket(body.changeTicket, 'admin', target.id, 'phone', target.phone);
        if (!tv.ok) return sendJSON(res, 400, { error: tv.error });
      }
    }
    const oldPhone = target.phone || '';
    if (phone) target.phone = phone;
    else delete target.phone; // 空值 = 解绑
    if (smsReady) {
      consumePhoneCode(phone || oldPhone);
      if (replacing) consumeChangeTicket(body.changeTicket);
    }
    saveAdmin();
    logOperation(me, 'bind_admin_phone', {
      targetUser: { id: target.id, nickname: target.username },
      context: phone ? `为管理员「${target.username}」绑定手机号 ${maskPhone(phone)}` : `解绑管理员「${target.username}」的手机号`,
    });
    if (phone && oldPhone && oldPhone !== phone) notifyPhoneSecurityChange(oldPhone, phone, { nickname: target.username });
    console.log(`[i] 管理员手机号已${phone ? `绑定 ${maskPhone(phone)}${oldPhone ? '（原 ' + maskPhone(oldPhone) + '）' : ''}` : '解绑'}: ${target.username}`);
    return sendJSON(res, 200, { ok: true, admin: publicAdmin(target) });
  }

  if (method === 'POST' && pathname === '/api/admin/bind-email') {
    const body = await readBody(req, undefined, res);
    const me = requireAdmin(req);
    const target = admins.find(a => a.id === body.adminId)
      || admins.find(a => String(a.username).trim() === String(body.username || '').trim())
      || admins.find(a => a.id === me.id);
    if (!target) return sendJSON(res, 400, { error: '管理员不存在' });
    if (target.id !== me.id && !me.isSuperAdmin && me.role !== 'superadmin' && me.role !== 'owner') {
      return sendJSON(res, 403, { error: '仅超级管理员可为他人绑定邮箱' });
    }
    const email = String(body.email || '').trim().toLowerCase();
    if (!email) return sendJSON(res, 400, { error: '请填写新邮箱（解绑请用 /api/admin/unbind-email）' });
    if (!isValidEmail(email)) return sendJSON(res, 400, { error: '请输入正确的邮箱地址' });
    const code = String(body.code || '').trim();
    if (!code) return sendJSON(res, 400, { error: '请输入邮箱验证码' });
    const cv = verifyEmailCode(email, code, 'admin-bind');
    if (!cv.ok) return sendJSON(res, 400, { error: cv.error });
    const oldEmail = target.email || '';
    if (oldEmail) {
      const tv = verifyEmailChangeTicket(body.changeTicket, 'admin', target.id, oldEmail);
      if (!tv.ok) return sendJSON(res, 400, { error: tv.error });
    }
    const other = admins.find(a => a.id !== target.id && a.email && a.email.toLowerCase() === email);
    if (other) return sendJSON(res, 400, { error: '该邮箱已被其他管理员绑定' });
    const dupUser = findUserByEmail(email);
    if (dupUser) return sendJSON(res, 400, { error: '该邮箱已被选手账号绑定，请更换' });
    target.email = email;
    target.emailVerified = true;
    consumeEmailCode(email);
    if (oldEmail) { consumeEmailChangeTicket(body.changeTicket); notifyEmailSecurityChange(oldEmail, email, '管理员'); }
    saveAdmin();
    logOperation(me, 'bind_admin_email', {
      targetUser: { id: target.id, nickname: target.username },
      context: `为管理员「${target.username}」${oldEmail ? '改绑' : '绑定'}邮箱 ${email}`,
    });
    console.log(`[i] 管理员邮箱${oldEmail ? '改绑' : '绑定'} ${email}: ${target.username}`);
    return sendJSON(res, 200, { ok: true, admin: publicAdmin(target) });
  }

  if (method === 'POST' && pathname === '/api/admin/unbind-email') {
    const body = await readBody(req, undefined, res);
    const me = requireAdmin(req);
    const target = admins.find(a => a.id === body.adminId)
      || admins.find(a => String(a.username).trim() === String(body.username || '').trim())
      || admins.find(a => a.id === me.id);
    if (!target) return sendJSON(res, 400, { error: '管理员不存在' });
    if (target.id !== me.id && !me.isSuperAdmin && me.role !== 'superadmin' && me.role !== 'owner') {
      return sendJSON(res, 403, { error: '仅超级管理员可为他人解绑邮箱' });
    }
    const email = String(body.email || target.email || '').trim().toLowerCase();
    const code = String(body.code || '').trim();
    if (!target.email) return sendJSON(res, 400, { error: '该管理员尚未绑定邮箱' });
    if (email !== target.email.toLowerCase()) return sendJSON(res, 400, { error: '邮箱地址与该管理员已绑定的不一致' });
    if (!code && !String(body.changeTicket || '').trim()) return sendJSON(res, 400, { error: '请输入邮箱验证码（解绑也需验证）' });
    if (code) {
      const cv = verifyEmailCode(email, code, 'admin-unbind');
      if (!cv.ok) return sendJSON(res, 400, { error: cv.error });
    } else {
      const tv = verifyEmailChangeTicket(body.changeTicket, 'admin', target.id, target.email);
      if (!tv.ok) return sendJSON(res, 400, { error: tv.error });
    }
    const oldEmail = target.email;
    target.email = '';
    target.emailVerified = false;
    consumeEmailCode(email);
    consumeEmailChangeTicket(body.changeTicket);
    saveAdmin();
    notifyEmailSecurityChange(oldEmail, '', '管理员');
    logOperation(me, 'bind_admin_email', {
      targetUser: { id: target.id, nickname: target.username },
      context: `解绑管理员「${target.username}」的邮箱 ${oldEmail}`,
    });
    console.log(`[i] 管理员邮箱解绑 ${oldEmail}: ${target.username}`);
    return sendJSON(res, 200, { ok: true, admin: publicAdmin(target), unbound: true });
  }

  if (method === 'POST' && pathname === '/api/admin/toggle-admin-status') {
    const body = await readBody(req, undefined, res);
    const me = requireAdmin(req);
    if (!me.isSuperAdmin && me.role !== 'superadmin' && me.role !== 'owner') {
      return sendJSON(res, 403, { error: '仅超级管理员可禁用/启用管理员' });
    }
    const target = admins.find(a => a.id === body.adminId)
      || admins.find(a => String(a.username).trim() === String(body.username || '').trim());
    if (!target) return sendJSON(res, 400, { error: '管理员不存在' });
    if (target.id === me.id) return sendJSON(res, 400, { error: '不能禁用当前登录的管理员' });
    if (target.isSuperAdmin || target.role === 'superadmin' || target.role === 'owner') {
      return sendJSON(res, 403, { error: '超级管理员不能被禁用' });
    }
    const disabled = !!body.disabled;
    target.disabled = disabled;
    if (disabled) target.token = null; // 禁用后强制下线
    saveAdmin();
    logOperation(me, disabled ? 'disable_admin' : 'enable_admin', {
      targetUser: { id: target.id, nickname: target.username },
      context: `${disabled ? '禁用' : '启用'}管理员「${target.username}」`,
    });
    console.log(`[i] ${disabled ? '禁用' : '启用'}管理员: ${target.username}`);
    return sendJSON(res, 200, { ok: true, admin: publicAdmin(target) });
  }

  // 操作日志 -------
  if (method === 'GET' && pathname === '/api/admin/operation-logs') {
    const me = requireAdmin(req);
    if (!me) return sendJSON(res, 401, { error: '请先登录管理后台' });
    // 超级管理员可查看全部日志；店长仅可查看本店操作 + 自己操作；普通管理员仅看自己操作
    let logs = operationLogs;
    if (isStoreAdmin(me)) {
      const ids = adminStoreIds(me);
      logs = logs.filter(l => (l.storeId && ids.indexOf(l.storeId) >= 0) || l.adminId === me.id);
    } else if (!me.isSuperAdmin && me.role !== 'superadmin' && me.role !== 'owner') {
      logs = logs.filter(l => l.adminId === me.id);
    }
    const action = (url.searchParams.get('action') || '').trim();
    const adminName = (url.searchParams.get('admin') || '').trim();
    if (action) logs = logs.filter(l => l.action === action);
    if (adminName) logs = logs.filter(l => String(l.adminUsername || '').toLowerCase().includes(adminName.toLowerCase()));
    // 超管可按门店筛选操作日志（店长已在上方强制按授权门店过滤，二者叠加）
    const storeF = (url.searchParams.get('storeId') || '').trim();
    if (storeF && (me.isSuperAdmin || me.role === 'superadmin' || me.role === 'owner')) {
      logs = logs.filter(l => (l.storeId || MAIN_STORE_ID) === storeF);
    }
    // 分页：默认每页 50 条
    const page = Math.max(1, parseInt(url.searchParams.get('page') || '1', 10) || 1);
    const pageSize = Math.min(100, Math.max(10, parseInt(url.searchParams.get('pageSize') || '50', 10) || 50));
    const total = logs.length;
    const slice = logs.slice((page - 1) * pageSize, page * pageSize);
    return sendJSON(res, 200, {
      ok: true, total, page, pageSize, logs: slice, superAdmin: !!me.isSuperAdmin,
      scope: isStoreAdmin(me) ? { storeId: adminStoreIds(me)[0] || MAIN_STORE_ID, storeName: storeNameById(adminStoreIds(me)[0] || MAIN_STORE_ID), isStoreAdmin: true } : { isStoreAdmin: false },
    });
  }

  // 管理操作（后台会员管理使用） -------
  if (method === 'GET' && pathname === '/api/admin/users') {
    const me = requireAdmin(req);
    if (!me) return sendJSON(res, 401, { error: '请先登录管理后台' });
    // 店长视图：仅暴露其本店隔离资产；超管可 ?storeId= 指定查看某店（不传=全部门店完整资产）
    const q = (url.searchParams.get('storeId') || '').trim();
    const scopeStore = resolveScopeStore(me, q);
    const usersOut = users.map(u => publicUser(u, scopeStore ? { storeId: scopeStore } : null));
    return sendJSON(res, 200, {
      ok: true,
      users: usersOut,
      scope: scopeStore ? { storeId: scopeStore, storeName: storeNameById(scopeStore), isStoreAdmin: !!(me.isSuperAdmin || me.role === 'superadmin' || me.role === 'owner' || isStoreAdmin(me)) } : { isStoreAdmin: false },
    });
  }

  if (method === 'POST' && pathname === '/api/admin/update-user') {
    const body = await readBody(req, undefined, res);
    const me = requireAdmin(req);
    if (!me.isSuperAdmin && me.role !== 'superadmin' && me.role !== 'owner') {
      return sendJSON(res, 403, { error: '仅超级管理员可编辑用户资料' });
    }
    const u = users.find(x => x.id === body.userId);
    if (!u) return sendJSON(res, 400, { error: '用户不存在' });
    const name = String(body.name || '').trim();
    const phone = String(body.phone || '').trim();
    if (name) u.nickname = name.slice(0, 20);
    if (phone) u.phone = phone;
    // 邮箱字段：空 = 解绑；非空则校验格式 + 唯一性
    if (body.email !== undefined) {
      const email = String(body.email || '').trim().toLowerCase();
      if (!email) {
        u.email = '';
        u.emailVerified = false;
      } else {
        if (!isValidEmail(email)) return sendJSON(res, 400, { error: '邮箱格式不正确' });
        const other = findUserByEmail(email);
        if (other && other.id !== u.id) return sendJSON(res, 400, { error: '该邮箱已被其他账号占用' });
        // 超管直接重置 = 视为已验证；选手可在「我的」页用验证码自助验证
        u.email = email;
        u.emailVerified = true;
      }
    }
    saveUsers();
    const changed = [];
    if (name) changed.push('昵称');
    if (phone) changed.push('手机号');
    if (body.email !== undefined) changed.push('邮箱');
    logOperation(me, 'edit_user', {
      targetUser: { id: u.id, nickname: u.nickname, memberNo: u.memberNo || 0 },
      context: `编辑注册用户「${u.nickname}」资料（${changed.join('/') || '无变更'}）`,
    });
    return sendJSON(res, 200, { ok: true });
  }

  if (method === 'GET' && pathname === '/api/admin/user-transactions') {
    const me = requireAdmin(req);
    const user = users.find(u => u.id === url.searchParams.get('userId'));
    if (!user) return sendJSON(res, 400, { error: '用户不存在' });
    // 门店行权限：店长只能看「发生在本店」的流水（与 publicUser 的店长视图同口径），
    // 公共数据（周票/月票/冠军卡/邀请函/积分）流水不按门店切分，仍完整可见。
    const txScope = me ? resolveScopeStore(me, '') : null;
    const list = txScope
      ? (user.transactions || []).filter(tx => (tx.storeId || MAIN_STORE_ID) === txScope)
      : (user.transactions || []);
    // 流水不做条数截断（与「流水零限制」一致：会员流水弹窗需能回溯全部记录）
    return sendJSON(res, 200, { ok: true, transactions: list, scopeStore: txScope || null });
  }

  if (method === 'GET' && pathname === '/api/admin/transactions-export') {
    const me = requireAdmin(req);
    if (!me) return sendJSON(res, 401, { error: '请先登录管理后台' });
    // 超管可导出全部；店长仅可导出其本店流水（门店财务独立）
    if (!me.isSuperAdmin && me.role !== 'superadmin' && me.role !== 'owner' && !isStoreAdmin(me)) {
      return sendJSON(res, 403, { error: '仅超级管理员或分店管理员可导出流水报表' });
    }
    const userId = (url.searchParams.get('userId') || '').trim();
    const from = (url.searchParams.get('from') || '').trim();
    const to = (url.searchParams.get('to') || '').trim();
    const scopeStore = resolveScopeStore(me, (url.searchParams.get('storeId') || '').trim());
    const rows = reportTools.gatherTxRows(users, localFlow, {
      userId: userId || null, from: from || null, to: to || null,
      storeId: scopeStore || undefined,
    });
    return sendJSON(res, 200, {
      ok: true,
      count: rows.length,
      rows,
      scope: scopeStore ? { storeId: scopeStore, storeName: storeNameById(scopeStore), isStoreAdmin: true } : { isStoreAdmin: false },
    });
  }

  const canSuper = (me) => !!(me && (me.isSuperAdmin || me.role === 'superadmin' || me.role === 'owner'));
  const requireSuper = (me) => {
    if (!me) return { error: '请先登录管理员账号' };
    if (!canSuper(me)) return { error: '仅超级管理员可执行该操作' };
    return null; // 授权通过
  };
  const safeTaskCfg = (src, isReport) => {
    const def = isReport
      ? { enabled: false, freq: 'daily', hour: 23, minute: 30, weekDay: 1, monthDay: 1, month: 1, everyDays: 7, outDir: '', lastRunAt: null, lastFrom: null }
      : { enabled: false, freq: 'daily', hour: 23, minute: 0, weekDay: 1, monthDay: 1, month: 1, everyDays: 7, outDir: '', keep: 20, lastRunAt: null };
    const freq = ['daily', 'weekly', 'monthly', 'quarterly', 'yearly', 'custom'].includes(src.freq) ? src.freq : def.freq;
    return {
      enabled: !!src.enabled,
      freq,
      hour: Math.max(0, Math.min(23, parseInt(src.hour, 10) || 0)),
      minute: Math.max(0, Math.min(59, parseInt(src.minute, 10) || 0)),
      weekDay: Math.max(1, Math.min(7, parseInt(src.weekDay, 10) || 1)),
      monthDay: Math.max(1, Math.min(31, parseInt(src.monthDay, 10) || 1)),
      month: Math.max(1, Math.min(12, parseInt(src.month, 10) || 1)),
      everyDays: Math.max(1, Math.min(365, parseInt(src.everyDays, 10) || 7)),
      outDir: String(src.outDir || '').trim().replace(/[<>"|?*]/g, ''),
      keep: isReport ? (def.keep) : Math.max(1, Math.min(200, parseInt(src.keep, 10) || 20)),
      lastRunAt: null, // 时间点由服务端管理
      lastFrom: null,
    };
  };

  // 全局流水（线上注册用户 + 本地会员镜像，服务端权威汇总；含本地）
  if (method === 'GET' && pathname === '/api/admin/global-transactions') {
    const me = requireAdmin(req);
    if (!me) return sendJSON(res, 401, { error: '请先登录管理后台' });
    // 仅超级管理员 / 分店管理员可查看（分店管理员按本店隔离）；普通管理员无权限
    if (!me.isSuperAdmin && me.role !== 'superadmin' && me.role !== 'owner' && !isStoreAdmin(me)) {
      return sendJSON(res, 403, { error: '仅超级管理员或分店管理员可查看全局流水' });
    }
    // 超管看全部；店长仅看其本店流水（多门店财务独立，门店隔离资产不跨店）
    const from = (url.searchParams.get('from') || '').trim() || null;
    const to = (url.searchParams.get('to') || '').trim() || null;
    const scopeStore = resolveScopeStore(me, (url.searchParams.get('storeId') || '').trim());
    const all = reportTools.gatherTxRows(users, localFlow, { unified: true, from, to, storeId: scopeStore || undefined });
    const fin = reportTools.financialSummary(all);
    // 明细不做条数截断：全量返回，供前端完整展示与回溯
    return sendJSON(res, 200, {
      ok: true,
      total: all.length,
      from: from || '', to: to || '',
      fin, rows: all,
      scope: scopeStore ? { storeId: scopeStore, storeName: storeNameById(scopeStore), isStoreAdmin: true } : { isStoreAdmin: false },
    });
  }

  if (method === 'GET' && pathname === '/api/admin/overview-stats') {
    const me = requireAdmin(req);
    if (!me) return sendJSON(res, 401, { error: '请先登录管理后台' });
    // 仅超级管理员 / 分店管理员可查看（分店管理员按本店隔离）；普通管理员无权限
    if (!me.isSuperAdmin && me.role !== 'superadmin' && me.role !== 'owner' && !isStoreAdmin(me)) {
      return sendJSON(res, 403, { error: '仅超级管理员或分店管理员可查看经营总览' });
    }
    const scopeStore = resolveScopeStore(me, (url.searchParams.get('storeId') || '').trim());
    const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
    const mk = () => ({ balance: 0, tickets: 0, monthly: 0, champion: 0, inviteUnused: 0, count: 0 });
    // 店长视图：仅统计本店隔离资产（余额/门票）+ 全局通用资产（月票/冠军卡/邀请函用于核销）
    if (scopeStore) {
      const all = reportTools.gatherTxRows(users, localFlow, { unified: false, storeId: scopeStore });
      const fin = reportTools.financialSummary(all);
      const online = mk(); const local = mk();
      (users || []).forEach(u => {
        online.count++;
        online.balance += getStoreBalance(u, scopeStore);
        online.tickets += getStoreTicket(u, scopeStore);
        online.monthly += Number(u.monthlyTickets) || 0;
        online.champion += Number(u.championCards) || 0;
        if (Array.isArray(u.invitations)) online.inviteUnused += u.invitations.filter(x => !x.used).length;
      });
      ((localFlow && localFlow.members) || []).forEach(m => {
        if ((m.storeId || MAIN_STORE_ID) === scopeStore) {
          local.count++;
          local.balance += Number(m.balance) || 0;
          local.tickets += Number(m.tickets) || 0;
          local.monthly += Number(m.monthlyTickets) || 0;
          local.champion += Number(m.championCards) || 0;
          if (Array.isArray(m.invitations)) local.inviteUnused += m.invitations.filter(x => !x.used).length;
        }
      });
      online.balance = r2(online.balance); local.balance = r2(local.balance);
      return sendJSON(res, 200, { ok: true, generatedAt: new Date().toISOString(), fin, inv: { online, local }, scope: { storeId: scopeStore, storeName: storeNameById(scopeStore), isStoreAdmin: true } });
    }
    const all = reportTools.gatherTxRows(users, localFlow, { unified: false });
    const fin = reportTools.financialSummary(all);
    const online = mk(); const local = mk();
    const addTo = (bk, u) => {
      bk.count++;
      bk.balance += Number(u.balance) || 0;
      bk.tickets += Number(u.tickets) || 0;
      bk.monthly += Number(u.monthlyTickets) || 0;
      bk.champion += Number(u.championCards) || 0;
      if (Array.isArray(u.invitations)) bk.inviteUnused += u.invitations.filter(x => !x.used).length;
    };
    (users || []).forEach(u => addTo(online, u));
    ((localFlow && localFlow.members) || []).forEach(m => addTo(local, m));
    online.balance = r2(online.balance); local.balance = r2(local.balance);
    return sendJSON(res, 200, { ok: true, generatedAt: new Date().toISOString(), fin, inv: { online, local }, scope: { isStoreAdmin: false } });
  }

  // 本地会员数据镜像同步（浏览器后台维护本地会员，推送给服务器供报表/备份合并）
  if (method === 'POST' && pathname === '/api/admin/local-flow-sync') {
    const me = requireAdmin(req);
    if (!me) return sendJSON(res, 401, { error: '请先登录' });
    const body = await readBody(req, undefined, res);
    let members = Array.isArray(body.members) ? body.members : (localFlow.members || []);
    // 店长同步的本地会员强制归属本店（门店隔离）
    if (isStoreAdmin(me)) {
      const sid = adminStoreIds(me)[0] || MAIN_STORE_ID;
      members = members.map(m => Object.assign({}, m, { storeId: sid }));
    }
    localFlow = {
      members,
      transactions: Array.isArray(body.transactions) ? body.transactions : (localFlow.transactions || []),
      updatedAt: new Date().toISOString(),
    };
    saveJSON(LOCAL_FLOW_FILE, localFlow);
    // 镜像更新后广播，其他管理端 / 页面可立即重新拉取（带 origin 防止发起端自身回环重渲染）
    broadcast({ type: 'local_flow_updated', origin: String(body.clientId || ''), at: localFlow.updatedAt });
    return sendJSON(res, 200, { ok: true, members: localFlow.members.length, transactions: localFlow.transactions.length });
  }
  if (method === 'GET' && pathname === '/api/admin/local-flow') {
    const me = requireAdmin(req);
    if (!me) return sendJSON(res, 401, { error: '请先登录' });
    let members = localFlow.members || [];
    let transactions = localFlow.transactions || [];
    // 店长仅看本店本地会员与本店流水
    if (isStoreAdmin(me)) {
      const sid = adminStoreIds(me)[0] || MAIN_STORE_ID;
      const mStore = {};
      (localFlow.members || []).forEach(m => { mStore[m.id] = m.storeId || MAIN_STORE_ID; });
      members = members.filter(m => (m.storeId || MAIN_STORE_ID) === sid);
      transactions = transactions.filter(tx => (tx.storeId || mStore[tx.memberId] || MAIN_STORE_ID) === sid);
    }
    return sendJSON(res, 200, {
      ok: true,
      members,
      transactions,
      updatedAt: localFlow.updatedAt || '',
      scope: isStoreAdmin(me) ? { storeId: adminStoreIds(me)[0] || MAIN_STORE_ID, storeName: storeNameById(adminStoreIds(me)[0] || MAIN_STORE_ID), isStoreAdmin: true } : { isStoreAdmin: false },
    });
  }

  // 本地会员操作（小程序等非浏览器端）：作用于服务器镜像 localFlow.members 并广播 local_flow_updated；
  // 浏览器合并保留本机独有会员，删除需在电脑端执行
  if (method === 'POST' && pathname === '/api/admin/local-member-op') {
    const me = requireAdmin(req);
    if (!me) return sendJSON(res, 401, { error: '请先登录' });
    const body = await readBody(req, undefined, res);
    const memberId = String(body.memberId || '');
    const op = String(body.op || '');
    const data = body.data || {};
    if (!Array.isArray(localFlow.members)) localFlow.members = [];
    if (!Array.isArray(localFlow.transactions)) localFlow.transactions = [];
    const m = localFlow.members.find(x => x && x.id === memberId);
    if (!m) return sendJSON(res, 400, { error: '本地会员不存在（可能尚未同步到服务器，请在电脑端刷新后重试）' });
    // 门店隔离：店长操作强制落本店；超管保留会员原有门店（同步时由客户端带门店）
    if (isStoreAdmin(me)) m.storeId = adminStoreIds(me)[0] || MAIN_STORE_ID;

    const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
    const pushLocalTx = (type, amount, ticketCount, desc, points) => {
      localFlow.transactions.unshift({
        id: 'ltx_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
        memberId: m.id, type,
        amount: amount || 0, ticketCount: ticketCount || 0, points: points || 0,
        desc: desc || '', createdAt: new Date().toISOString(),
        balanceAfter: m.balance || 0,
        assetsAfter: {
          balance: m.balance || 0, tickets: m.tickets || 0,
          monthlyTickets: m.monthlyTickets || 0, championCards: m.championCards || 0,
        },
        balanceConsume: amount < 0 ? Math.abs(amount) : 0,
      });
    };
    const notePrefix = data.note ? String(data.note).trim() + ' · ' : '';
    let action = 'local_member_op';
    let context = '';
    let memberName = m.name || m.nickname || '';

    if (op === 'recharge') {
      const amount = r2(Math.max(0, Number(data.amount) || 0));
      if (amount <= 0) return sendJSON(res, 400, { error: '请输入有效充值金额' });
      m.balance = r2((m.balance || 0) + amount);
      m.totalRecharge = r2((m.totalRecharge || 0) + amount);
      pushLocalTx('recharge', amount, 0, notePrefix + '管理员充值');
      action = 'recharge';
      context = `给本地会员 ${memberName}（#${m.memberNo || 0}）充值 ¥${amount}`;
    } else if (op === 'issue' || op === 'deduct') {
      const kind = ['monthly', 'champion', 'ticket'].indexOf(data.kind) >= 0 ? data.kind : 'ticket';
      const count = Math.floor(Number(data.count) || 0);
      if (count <= 0) return sendJSON(res, 400, { error: '请输入有效数量' });
      const field = kind === 'monthly' ? 'monthlyTickets' : (kind === 'champion' ? 'championCards' : 'tickets');
      const label = kind === 'monthly' ? '月票' : (kind === 'champion' ? '冠军卡' : '门票');
      const signed = op === 'issue' ? count : -Math.min(count, m[field] || 0);
      m[field] = Math.max(0, (m[field] || 0) + signed);
      const type = op === 'issue'
        ? (kind === 'monthly' ? 'monthly_ticket_award' : (kind === 'champion' ? 'champion_card_award' : 'ticket_award'))
        : (kind === 'monthly' ? 'monthly_ticket_deduct' : (kind === 'champion' ? 'champion_card_deduct' : 'ticket_deduct'));
      pushLocalTx(type, 0, signed, notePrefix + `管理员${op === 'issue' ? '发放' : '扣减'} ${count} 张${label}`);
      action = op === 'issue' ? (kind === 'monthly' ? 'issue_monthly_ticket' : (kind === 'champion' ? 'issue_champion_card' : 'issue_ticket'))
                              : (kind === 'monthly' ? 'deduct_monthly_ticket' : (kind === 'champion' ? 'deduct_champion_card' : 'deduct_ticket'));
      context = `给本地会员 ${memberName}（#${m.memberNo || 0}）${op === 'issue' ? '发放' : '扣减'} ${count} 张${label}`;
    } else if (op === 'update') {
      if (data.name !== undefined) m.name = String(data.name).trim().slice(0, 20);
      if (data.nickname !== undefined) m.nickname = String(data.nickname).trim().slice(0, 20);
      if (data.phone !== undefined) m.phone = String(data.phone).trim();
      if (data.avatar !== undefined) m.avatar = String(data.avatar).trim();
      memberName = m.name || memberName;
      action = 'edit_member';
      context = `编辑本地会员 ${memberName}（#${m.memberNo || 0}）资料`;
    } else if (op === 'set_status') {
      m.disabled = !!data.disabled;
      action = m.disabled ? 'disable_member' : 'enable_member';
      context = `${m.disabled ? '禁用' : '启用'}本地会员 ${memberName}（#${m.memberNo || 0}）`;
    } else if (op === 'invitation_issue') {
      if (!Array.isArray(m.invitations)) m.invitations = [];
      const tname = String(data.tname || '邀请赛');
      if (m.invitations.some(v => !v.used && v.tid && v.tid === String(data.tid || ''))) {
        return sendJSON(res, 400, { error: `「${memberName}」已持有本场邀请函，请勿重复发放` });
      }
      m.invitations.push({
        id: 'inv_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
        code: String(data.code || genServerInviteCode()),
        tid: String(data.tid || ''), tname, used: false,
        createdAt: new Date().toISOString(), note: String(data.note || ''),
      });
      action = 'invitation_issue';
      context = `给本地会员 ${memberName}（#${m.memberNo || 0}）发放邀请函「${tname}」`;
    } else if (op === 'invitation_revoke') {
      const invId = String(data.invitationId || '');
      const before = (m.invitations || []).length;
      m.invitations = (m.invitations || []).filter(v => v.id !== invId);
      action = 'invitation_revoke';
      context = `撤回本地会员 ${memberName}（#${m.memberNo || 0}）的邀请函（${before - m.invitations.length} 张）`;
    } else {
      return sendJSON(res, 400, { error: '不支持的操作：' + op });
    }

    m.updatedAt = new Date().toISOString();
    localFlow.updatedAt = m.updatedAt;
    saveJSON(LOCAL_FLOW_FILE, localFlow);
    broadcast({ type: 'local_flow_updated', origin: 'server:' + me.id, at: localFlow.updatedAt });
    logOperation(me, action, {
      targetUser: { id: m.id, nickname: m.name || m.nickname || '', memberNo: m.memberNo || 0 },
      context,
      meta: { source: 'local-mirror', clientName: String(body.clientName || ''), storeId: m.storeId || MAIN_STORE_ID },
      storeId: m.storeId || MAIN_STORE_ID,
    });
    return sendJSON(res, 200, { ok: true, member: m, members: localFlow.members.length });
  }

  // 报表配置（GET/POST）
  if (method === 'GET' && pathname === '/api/admin/report-config') {
    const me = requireAdmin(req);
    if (requireSuper(me)) return sendJSON(res, 403, { error: '仅超级管理员可配置流水报表' });
    return sendJSON(res, 200, { ok: true, config: serverConfig.reportTask, dir: taskOutDir('report') });
  }
  if (method === 'POST' && pathname === '/api/admin/report-config') {
    const me = requireAdmin(req);
    if (requireSuper(me)) return sendJSON(res, 403, { error: '仅超级管理员可配置流水报表' });
    const body = await readBody(req, undefined, res);
    const src = body.config || body;
    const prev = serverConfig.reportTask || {};
    // 收件人支持多邮箱：逗号 / 分号（半角·全角）/ 空格分隔，自动去重并剔除非法地址
    const recipients = parseEmailList(src.emailTo);
    const emailTo = recipients.join(',');
    const next = { emailEnabled: !!src.emailEnabled, emailTo };
    if (next.emailEnabled && !recipients.length) {
      return sendJSON(res, 400, { error: '启用邮件推送前请先填写至少一个有效的收件邮箱' });
    }
    if (reportMailNeedsTicket(prev, next)) {
      const g = gateSuperTicket(req, me, body);
      if (!g.ok) return sendJSON(res, 403, { ok: false, needSuperAuth: true, error: g.error || '修改报表邮件推送设置需超级管理员身份验证' });
    }
    serverConfig.reportTask = Object.assign({}, serverConfig.reportTask, safeTaskCfg(src, true), {
      lastRunAt: prev.lastRunAt,
      lastFrom: prev.lastFrom,
      emailEnabled: next.emailEnabled,
      emailTo: emailTo,
    });
    saveJSON(CONFIG_FILE, serverConfig);
    const mailTxt = next.emailEnabled
      ? `，邮件推送 → ${recipients.length} 个收件人（${recipients.join('、')}）`
      : (prev.emailEnabled ? '，已关闭邮件推送' : '');
    logOperation(me, 'report_config', { context: `更新流水报表定时任务（${serverConfig.reportTask.freq} ${serverConfig.reportTask.enabled ? '启用' : '停用'}${mailTxt}）` });
    return sendJSON(res, 200, { ok: true, config: serverConfig.reportTask, recipients });
  }
  // 立即生成报表
  if (method === 'POST' && pathname === '/api/admin/report-now') {
    const me = requireAdmin(req);
    if (requireSuper(me)) return sendJSON(res, 403, { error: '仅超级管理员可生成流水报表' });
    const dir = taskOutDir('report');
    const rows = reportTools.gatherTxRows(users, localFlow, {}); // 报表含本地会员流水
    const names = reportTools.writeReport(dir, rows, {
      clubName: serverConfig.clubName || '', timeRange: '全部（导出时刻）',
      generatedAt: new Date().toISOString(),
    });
    logOperation(me, 'report_export', { context: `立即导出流水报表 → ${names.csv} / ${names.html}` });
    return sendJSON(res, 200, { ok: true, dir, names });
  }

  // 备份配置（GET/POST）+ 立即备份
  if (method === 'GET' && pathname === '/api/admin/backup-config') {
    const me = requireAdmin(req);
    if (requireSuper(me)) return sendJSON(res, 403, { error: '仅超级管理员可配置自动备份' });
    return sendJSON(res, 200, { ok: true, config: serverConfig.backupTask, dir: taskOutDir('backup') });
  }
  if (method === 'POST' && pathname === '/api/admin/backup-config') {
    const me = requireAdmin(req);
    if (requireSuper(me)) return sendJSON(res, 403, { error: '仅超级管理员可配置自动备份' });
    const body = await readBody(req, undefined, res);
    serverConfig.backupTask = Object.assign({}, serverConfig.backupTask, safeTaskCfg(body.config || body, false), { lastRunAt: serverConfig.backupTask.lastRunAt });
    saveJSON(CONFIG_FILE, serverConfig);
    logOperation(me, 'backup_config', { context: `更新自动备份任务（${serverConfig.backupTask.freq} ${serverConfig.backupTask.enabled ? '启用' : '停用'}）` });
    return sendJSON(res, 200, { ok: true, config: serverConfig.backupTask });
  }
  if (method === 'POST' && pathname === '/api/admin/backup-now') {
    const me = requireAdmin(req);
    if (requireSuper(me)) return sendJSON(res, 403, { error: '仅超级管理员可执行备份' });
    const dir = taskOutDir('backup');
    const payload = assembleFullBackup();
    const name = reportTools.writeBackup(dir, payload);
    logOperation(me, 'backup_export', { context: `一键完整备份 → ${name}（含充值订单 ${payload.rechargeOrders.length} 笔 / 公告素材 ${payload.binaryFiles.length} 个）` });
    return sendJSON(res, 200, { ok: true, dir, name, exportedAt: payload.exportedAt, included: payload.included });
  }

  // 读取 SMTP 配置（不回传密码）
  if (method === 'GET' && pathname === '/api/admin/email-config') {
    const me = requireAdmin(req);
    if (requireSuper(me)) return sendJSON(res, 403, { error: '仅超级管理员可配置邮件' });
    const e = serverConfig.email || {};
    return sendJSON(res, 200, {
      ok: true,
      config: { enabled: !!e.enabled, host: e.host || '', port: e.port || 465, secure: !!e.secure, user: e.user || '', from: e.from || '', pass: e.pass || '', jsonTransport: !!e.jsonTransport },
      ready: !!(nodemailer && e.enabled && (e.jsonTransport || (e.host && e.user && e.pass))),
    });
  }
  // 保存 SMTP 配置（密码留空则不覆盖原值）
  if (method === 'POST' && pathname === '/api/admin/email-config') {
    const me = requireAdmin(req);
    if (requireSuper(me)) return sendJSON(res, 403, { error: '仅超级管理员可配置邮件' });
    const body = await readBody(req, undefined, res);
    // 功能开关门禁：邮件服务「已开启」后，关闭或修改参数都需超管二次身份验证；仅「关闭 → 开启」免验证
    if (toggleNeedsTicket(!!(serverConfig.email && serverConfig.email.enabled), body)) {
      const g = gateSuperTicket(req, me, body);
      if (!g.ok) return sendJSON(res, 403, { ok: false, needSuperAuth: true, error: g.error });
    }
    const e = serverConfig.email || { enabled: false, host: '', port: 465, secure: true, user: '', pass: '', from: '' };
    e.enabled = !!body.enabled;
    e.jsonTransport = !!body.jsonTransport; // 测试模式：仅构建不真实发送
    e.host = String(body.host || '').trim();
    e.port = Math.max(1, Math.min(65535, parseInt(body.port, 10) || 465));
    e.secure = body.secure !== false && body.secure !== 'false';
    e.user = String(body.user || '').trim();
    e.from = String(body.from || '').trim() || e.user;
    if (body.pass && String(body.pass).length > 0) e.pass = String(body.pass); // 留空不覆盖
    serverConfig.email = e;
    resetEmailTransporter();
    saveJSON(CONFIG_FILE, serverConfig);
    logOperation(me, 'email_config', { context: `更新 SMTP 配置（${e.enabled ? '启用' : '停用'} ${e.jsonTransport ? '测试模式' : e.host}）` });
    return sendJSON(res, 200, { ok: true, config: { enabled: e.enabled, host: e.host, port: e.port, secure: e.secure, user: e.user, from: e.from, pass: e.pass || '', jsonTransport: e.jsonTransport } });
  }
  // 发送测试邮件验证连接
  if (method === 'POST' && pathname === '/api/admin/email-test') {
    const me = requireAdmin(req);
    if (requireSuper(me)) return sendJSON(res, 403, { error: '仅超级管理员可测试邮件' });
    const body = await readBody(req, undefined, res);
    const to = String(body.to || '').trim() || (serverConfig.email && serverConfig.email.from) || '';
    if (!isValidEmail(to)) return sendJSON(res, 400, { error: '请填写有效的测试收件邮箱' });
    const clubName = serverConfig.clubName || '智竞俱乐部';
    const r = await sendEmail({
      to, subject: `【${clubName}】邮件发送测试`,
      text: '这是一封来自俱乐部管理系统的测试邮件，说明 SMTP 配置正确。',
      html: `<div style="font-family:sans-serif;padding:20px;"><h2>邮件发送测试</h2><p>这是一封来自 <b>${escapeHtml(clubName)}</b> 管理系统的测试邮件，说明 SMTP 配置正确。</p><p style="color:#9ca3af;">${escapeHtml(new Date().toLocaleString('zh-CN'))}</p></div>`,
    });
    if (!r.ok) return sendJSON(res, 400, { error: '发送失败：' + (r.error || '未知错误') });
    logOperation(me, 'email_test', { context: `发送 SMTP 测试邮件 → ${to}` });
    return sendJSON(res, 200, { ok: true, info: '测试邮件已发送，请检查收件箱' });
  }


  // —— 短信验证码服务配置（超级管理员）——
  // 读取：同时下发「服务商模板」（字段定义），供后台按所选服务商动态渲染表单
  if (method === 'GET' && pathname === '/api/admin/sms-config') {
    const me = requireAdmin(req);
    if (requireSuper(me)) return sendJSON(res, 403, { error: '仅超级管理员可配置短信服务' });
    const c = smsConfig();
    return sendJSON(res, 200, {
      ok: true,
      providers: SMS_PROVIDER_KEYS,
      templates: SMS_PROVIDER_TEMPLATES,
      config: Object.assign({}, c, { fields: c.p }),   // fields 为 config.p 的兼容别名
      ready: isSmsReady(),
      missing: smsMissingFields(c.provider, c.p),
      // 模拟模式：把最近发出的内容回显在后台，方便联调核对
      outbox: c.provider === 'mock'
        ? smsOutbox.slice(0, 10).map(x => ({ phone: maskPhone(x.phone), at: x.at, text: x.text, code: x.code }))
        : [],
    });
  }
  // 保存配置：按所选服务商的字段模板逐项落库；密码类字段留空 = 保留原值（与 SMTP 一致）
  if (method === 'POST' && pathname === '/api/admin/sms-config') {
    const me = requireAdmin(req);
    if (requireSuper(me)) return sendJSON(res, 403, { error: '仅超级管理员可配置短信服务' });
    const body = await readBody(req, undefined, res);
    // 功能开关门禁：短信服务「已开启」后，关闭或修改参数都需超管二次身份验证；仅「关闭 → 开启」免验证
    if (toggleNeedsTicket(!!(serverConfig.sms && serverConfig.sms.enabled), body)) {
      const g = gateSuperTicket(req, me, body);
      if (!g.ok) return sendJSON(res, 403, { ok: false, needSuperAuth: true, error: g.error });
    }
    const c = serverConfig.sms || {};
    c.enabled = !!body.enabled;
    c.authEnabled = !!body.authEnabled;   // 手机验证码登录/注册/找回密码 总开关
    c.provider = SMS_PROVIDER_KEYS.includes(body.provider) ? body.provider : 'mock';
    c.codeLen = Math.min(8, Math.max(4, parseInt(body.codeLen, 10) || 6));
    c.ttlSec = Math.min(1800, Math.max(60, parseInt(body.ttlSec, 10) || 600));
    c.resendSec = Math.min(600, Math.max(10, parseInt(body.resendSec, 10) || 60));
    const tpl = smsTemplate(c.provider);
    const prev = Object.assign({}, c.p || {});
    const incoming = (body.p && typeof body.p === 'object') ? body.p : {};
    const next = {};
    for (const f of tpl.fields) {
      const v = incoming[f.key];
      if (f.secret) next[f.key] = (v === undefined || v === null || String(v) === '') ? String(prev[f.key] || '') : String(v);
      else next[f.key] = String(v === undefined || v === null ? '' : v).trim();
    }
    c.p = next;
    for (const k of SMS_FIELD_KEYS) delete c[k];   // 清理早期平铺字段，避免与 p 出现双份
    serverConfig.sms = c;
    saveJSON(CONFIG_FILE, serverConfig);
    logOperation(me, 'sms_config', { context: `更新短信验证码服务（${c.enabled ? '启用' : '停用'} · ${tpl.label}）` });
    console.log(`[*] 短信验证码服务配置已更新（${c.enabled ? '启用' : '停用'} · ${tpl.label}，操作人：${me.username || me.phone || me.id}）`);
    const after = smsConfig();
    return sendJSON(res, 200, { ok: true, config: Object.assign({}, after, { fields: after.p }), ready: isSmsReady(), missing: smsMissingFields(c.provider, c.p) });
  }
  // 发送测试短信；body.dryRun = true 时只回显「将要发出的请求」，不真实调用
  if (method === 'POST' && pathname === '/api/admin/sms-test') {
    const me = requireAdmin(req);
    if (requireSuper(me)) return sendJSON(res, 403, { error: '仅超级管理员可测试短信服务' });
    const body = await readBody(req, undefined, res);
    const to = String(body.to || '').trim();
    if (!isValidPhone(to)) return sendJSON(res, 400, { error: '请填写有效的 11 位测试手机号' });
    const dryRun = !!body.dryRun;
    const clubName = serverConfig.clubName || '智竞俱乐部';
    const code = String(body.code || '123456').trim() || '123456';
    const text = `【${clubName}】您的短信验证码为 ${code}，${Math.round(smsConfig().ttlSec / 60)} 分钟内有效。如非本人操作请忽略。`;
    const r = await sendSms(to, text, code, { dryRun });
    if (!r.ok) return sendJSON(res, 400, { error: '发送失败：' + (r.error || '未知错误') });
    if (!dryRun) logOperation(me, 'sms_test', { context: `发送短信服务测试 → ${maskPhone(to)}` });
    return sendJSON(res, 200, {
      ok: true, mock: !!r.mock, dryRun: !!r.dryRun,
      preview: r.preview || null, providerResponse: r.info || '',
      provider: smsConfig().provider,
      info: r.dryRun ? '已生成发送请求（预览，未真实发出）'
        : (r.mock ? '模拟模式：短信未真实发送，可在下方「模拟发件箱」核对内容' : '测试短信已发送，请查收'),
    });
  }
  // 批量邮件：向勾选的注册用户群发通知（组织活动 / 赛事通知）。
  // 逐封发送（避免收件人互相可见），返回成功 / 跳过 / 失败统计，并写入操作日志。
  if (method === 'POST' && pathname === '/api/admin/email/bulk') {
    const me = requireAdmin(req);
    if (!me) return sendJSON(res, 401, { error: '请先登录管理后台' });
    const e = serverConfig.email || {};
    if (!nodemailer || !e.enabled) {
      return sendJSON(res, 400, { error: '邮件服务未启用：请先在「系统设置 → 邮件服务(SMTP)」配置并启用后重试' });
    }
    const body = await readBody(req, undefined, res);
    const ids = Array.isArray(body.userIds) ? body.userIds.map(x => String(x)).filter(Boolean) : [];
    const subject = String(body.subject || '').trim().slice(0, 120);
    const content = String(body.content || '').trim().slice(0, 5000);
    if (!ids.length) return sendJSON(res, 400, { error: '请至少勾选一位收件用户' });
    if (!subject) return sendJSON(res, 400, { error: '请填写邮件主题' });
    if (!content) return sendJSON(res, 400, { error: '请填写邮件内容' });
    const clubName = serverConfig.clubName || '智竞俱乐部';
    const html = '<div style="font-family:sans-serif;padding:20px;line-height:1.8;">'
      + content.split(/\r?\n/).map(l => `<p style="margin:0 0 8px;">${escapeHtml(l) || '&nbsp;'}</p>`).join('')
      + `<hr style="border:none;border-top:1px solid #eee;margin:16px 0;"><p style="color:#9ca3af;font-size:12px;">本邮件由「${escapeHtml(clubName)}」管理后台发送</p></div>`;
    const results = { total: 0, sent: 0, failed: 0, skipped: 0, errors: [] };
    for (const id of ids) {
      results.total++;
      const u = users.find(x => x.id === id);
      if (!u) { results.skipped++; results.errors.push({ id, error: '用户不存在' }); continue; }
      const to = String(u.email || '').trim();
      if (!to || !isValidEmail(to)) { results.skipped++; results.errors.push({ id, nickname: u.nickname, error: '未绑定有效邮箱' }); continue; }
      const r = await sendEmail({ to, subject, text: content, html });
      if (r.ok) results.sent++;
      else { results.failed++; results.errors.push({ id, nickname: u.nickname, email: to, error: r.error || '发送失败' }); }
    }
    logOperation(me, 'bulk_email', {
      context: `批量邮件群发（主题「${subject}」· 共 ${results.total} 人，成功 ${results.sent}${results.skipped ? `，跳过 ${results.skipped}` : ''}${results.failed ? `，失败 ${results.failed}` : ''}）`,
      meta: { subject, total: results.total, sent: results.sent, failed: results.failed, skipped: results.skipped, contentLength: content.length },
    });
    console.log(`[*] 批量邮件已发送：成功 ${results.sent}/${results.total}（操作人：${me.username || me.phone || me.id}）`);
    return sendJSON(res, 200, Object.assign({ ok: true }, results));
  }
  // 用户订阅通知任务配置（GET/POST，仅超管）
  if (method === 'GET' && pathname === '/api/admin/notify-config') {
    const me = requireAdmin(req);
    if (requireSuper(me)) return sendJSON(res, 403, { error: '仅超级管理员可配置订阅邮件' });
    return sendJSON(res, 200, { ok: true, config: serverConfig.notifyTask || { enabled: false, freq: 'weekly', hour: 9, minute: 0, weekDay: 1, monthDay: 1, month: 1, everyDays: 7, lastRunAt: null } });
  }
  if (method === 'POST' && pathname === '/api/admin/notify-config') {
    const me = requireAdmin(req);
    if (requireSuper(me)) return sendJSON(res, 403, { error: '仅超级管理员可配置订阅邮件' });
    const body = await readBody(req, undefined, res);
    const src = body.config || body;
    const def = serverConfig.notifyTask || { enabled: false, freq: 'weekly', hour: 9, minute: 0, weekDay: 1, monthDay: 1, month: 1, everyDays: 7, lastRunAt: null };
    const freq = ['daily', 'weekly', 'monthly', 'quarterly', 'yearly', 'custom'].includes(src.freq) ? src.freq : def.freq;
    serverConfig.notifyTask = {
      enabled: !!src.enabled,
      freq,
      hour: Math.max(0, Math.min(23, parseInt(src.hour, 10) || 0)),
      minute: Math.max(0, Math.min(59, parseInt(src.minute, 10) || 0)),
      weekDay: Math.max(1, Math.min(7, parseInt(src.weekDay, 10) || 1)),
      monthDay: Math.max(1, Math.min(31, parseInt(src.monthDay, 10) || 1)),
      month: Math.max(1, Math.min(12, parseInt(src.month, 10) || 1)),
      everyDays: Math.max(1, Math.min(365, parseInt(src.everyDays, 10) || 7)),
      lastRunAt: def.lastRunAt,
    };
    saveJSON(CONFIG_FILE, serverConfig);
    logOperation(me, 'notify_config', { context: `更新订阅邮件任务（${freq} ${serverConfig.notifyTask.enabled ? '启用' : '停用'}）` });
    return sendJSON(res, 200, { ok: true, config: serverConfig.notifyTask });
  }
  // 管理员为指定用户设置邮箱通知偏好（超管或具备用户编辑权限）
  if (method === 'POST' && pathname === '/api/admin/user-email-settings') {
    const body = await readBody(req, undefined, res);
    const me = requireAdmin(req);
    if (!me || (!me.isSuperAdmin && me.role !== 'superadmin' && me.role !== 'owner')) {
      return sendJSON(res, 403, { error: '仅超级管理员可设置用户邮箱通知' });
    }
    const u = users.find(x => x.id === body.userId);
    if (!u) return sendJSON(res, 400, { error: '用户不存在' });
    u.emailNotify = {
      balanceConsume: !!body.balanceConsume,
      subscribeFreq: ['none', 'weekly', 'monthly'].includes(body.subscribeFreq) ? body.subscribeFreq : 'none',
    };
    saveUsers();
    logOperation(me, 'user_email_notify', { context: `设置 ${u.nickname} 邮箱通知（消费通知:${u.emailNotify.balanceConsume?'开':'关'} 订阅:${u.emailNotify.subscribeFreq}）` });
    return sendJSON(res, 200, { ok: true });
  }

  // 一键恢复（服务器迁移：导入备份文件内容）
  // ⚠️ 关键设计：**先应答、后落盘**。旧实现把「几十万条用户 + 上百 MB 公告素材」的写入放在
  //   同一个同步流程里，Node 单线程会被整段阻塞几十秒 → 期间任何请求都超时，
  //   前端表现为「恢复备份后无法连接服务器，等半天也不行」。
  //   现在：内存切换（毫秒级）→ 立即 200 → 分片落盘（每片让出事件循环）。
  if (method === 'GET' && pathname === '/api/admin/restore-status') {
    const me = requireAdmin(req);
    if (requireSuper(me)) return sendJSON(res, 403, { error: '仅超级管理员可查看恢复状态' });
    return sendJSON(res, 200, {
      ok: true,
      running: !!__restoreState.running,
      done: !!__restoreState.done,
      error: __restoreState.error || '',
      startedAt: __restoreState.startedAt || 0,
      finishedAt: __restoreState.finishedAt || 0,
      counts: __restoreState.counts || null,
    });
  }
  if (method === 'POST' && pathname === '/api/admin/restore') {
    const me = requireAdmin(req);
    if (requireSuper(me)) return sendJSON(res, 403, { error: '仅超级管理员可执行恢复' });
    if (__restoreState.running) return sendJSON(res, 409, { error: '上一次恢复仍在写入数据，请稍候' });
    // 200MB：迁移级全量备份会把公告图片/附件等二进制 base64 内联进单文件，体积远超普通接口
    const body = await readBody(req, 200 * 1024 * 1024, res);
    const data = (body && body.backup) ? body.backup : body;
    if (!data || !Array.isArray(data.users) || !Array.isArray(data.tournaments)) {
      return sendJSON(res, 400, { error: '备份文件格式不正确（缺少 users/tournaments）' });
    }
    // ── 第一阶段：内存切换（毫秒级；失败则整体不落盘，回滚到错误应答）──
    try {
      if (Array.isArray(data.admins)) admins = data.admins;
      users = data.users;
      _userByIdCache = null;
      tournaments = data.tournaments;
      if (data.tournamentHistory && typeof data.tournamentHistory === 'object') tournamentHistory = data.tournamentHistory;
      if (Array.isArray(data.operationLogs)) operationLogs = data.operationLogs;
      // 多门店数据（与 users/tournaments 同级，迁移级完整还原）
      if (Array.isArray(data.stores)) stores = data.stores;
      if (Array.isArray(data.assetRecords)) assetRecords = data.assetRecords;
      if (data.localFlow && typeof data.localFlow === 'object') {
        localFlow = { members: [], transactions: [] };
        if (Array.isArray(data.localFlow.members)) localFlow.members = data.localFlow.members;
        if (Array.isArray(data.localFlow.transactions)) localFlow.transactions = data.localFlow.transactions;
      }
      if (data.config && typeof data.config === 'object') {
        const merged = Object.assign({}, serverConfig, data.config);
        serverConfig = merged;
        if (!Array.isArray(serverConfig.whitelist)) serverConfig.whitelist = [];
        if (!serverConfig.reportTask) serverConfig.reportTask = {};
        if (!serverConfig.backupTask) serverConfig.backupTask = {};
        if (!serverConfig.email) serverConfig.email = { enabled: false, host: '', port: 465, secure: true, user: '', pass: '', from: '' };
        if (!serverConfig.notifyTask) serverConfig.notifyTask = { enabled: false, freq: 'weekly', hour: 9, minute: 0, weekDay: 1, monthDay: 1, month: 1, everyDays: 7, lastRunAt: null };
        if (typeof serverConfig.reportTask.emailEnabled !== 'boolean') serverConfig.reportTask.emailEnabled = false;
        if (typeof serverConfig.reportTask.emailTo !== 'string') serverConfig.reportTask.emailTo = '';
      }
      // 选手风采：优先用备份顶层 showcase，其次用 extraFiles 里的 showcase.json（旧备份也能还原）
      const _showcaseSrc = (data.showcase && typeof data.showcase === 'object')
        ? data.showcase
        : ((data.extraFiles && data.extraFiles['showcase.json']) || null);
      if (_showcaseSrc && typeof _showcaseSrc === 'object') {
        showcase = { enabled: !!_showcaseSrc.enabled, items: Array.isArray(_showcaseSrc.items) ? _showcaseSrc.items : [] };
      }
      // 充值订单（财务凭证）—— 全量还原（内存缓存同步切换）
      let restoredRecharge = 0;
      if (Array.isArray(data.rechargeOrders)) {
        rechargeOrdersCache = data.rechargeOrders;
        restoredRecharge = data.rechargeOrders.length;
      }
      // 保留「当前操作的管理员」：备份里的管理员可能来自另一台服务器（密码未知 / 已被删），
      // 若直接整表覆盖，操作者会被立刻锁在门外（表现为登录不上、只能重装）。
      // 规则：操作者缺席则补进列表；其登录会话保留（其余管理员的旧 token 一律清空，需重新登录）。
      let __op = null;
      try {
        const opName = String((me && me.username) || '');
        __op = admins.find(a => a && ((me && a.id && a.id === me.id) || (opName && a.username === opName))) || null;
        if (!__op && me && me.username) {
          __op = Object.assign({}, me, { token: me.token || genToken() });
          admins = admins.concat([__op]);
        }
        if (__op) __op.token = (me && me.token) || __op.token || genToken();
        admins.forEach(a => { if (a !== __op) delete a.token; });
      } catch (eOp) { admins.forEach(a => { delete a.token; }); }
      __restoreState = {
        running: true, done: false, error: '',
        startedAt: Date.now(), finishedAt: 0,
        counts: { users: users.length, tournaments: tournaments.length, rechargeOrders: restoredRecharge },
      };
      // ── 第二阶段：立即应答（浏览器不会再等大文件写完）──
      sendJSON(res, 200, {
        ok: true, restoring: true,
        users: users.length,
        tournaments: tournaments.length,
        apiKeyChanged: !!(data.config && typeof data.config === 'object' && data.config.apiKeyEnc !== undefined),
        restored: {
          admins: admins.length,
          operationLogs: operationLogs.length,
          assetRecords: assetRecords.length,
          stores: stores.length,
          localFlow: (localFlow.transactions || []).length,
          rechargeOrders: restoredRecharge,
          extraFiles: Object.keys(data.extraFiles || {}).length,
          binaryFiles: Array.isArray(data.binaryFiles) ? data.binaryFiles.length : 0,
        },
      });
      // ── 第三阶段：后台分片落盘（每写完一个文件让出一次事件循环，服务始终保持可响应）──
      const snapshot = {
        users, tournaments, tournamentHistory, operationLogs, assetRecords,
        stores, localFlow, admins, serverConfig,
        rechargeOrders: rechargeOrdersCache || [],
        extraFiles: (data.extraFiles && typeof data.extraFiles === 'object') ? data.extraFiles : {},
        binaryFiles: Array.isArray(data.binaryFiles) ? data.binaryFiles : [],
      };
      restorePersistAsync(snapshot, me);
      return;
    } catch (e) {
      __restoreState = { running: false, done: false, error: e.message, startedAt: Date.now(), finishedAt: Date.now(), counts: null };
      return sendJSON(res, 500, { error: '恢复失败：' + e.message });
    }
  }

  // 备份 / 报表文件列表与下载（超管）
  if (method === 'GET' && pathname === '/api/admin/task-files') {
    const me = requireAdmin(req);
    if (requireSuper(me)) return sendJSON(res, 403, { error: '仅超级管理员可查看' });
    const kind = url.searchParams.get('kind') === 'report' ? 'report' : 'backup';
    const prefix = kind === 'report' ? '流水报表_' : '完整备份_';
    return sendJSON(res, 200, { ok: true, dir: taskOutDir(kind), files: reportTools.listFiles(taskOutDir(kind), prefix, 200) });
  }
  if (method === 'GET' && pathname === '/api/admin/task-file-download') {
    const me = requireAdmin(req);
    if (requireSuper(me)) return sendJSON(res, 403, { error: '仅超级管理员可下载' });
    const kind = url.searchParams.get('kind') === 'report' ? 'report' : 'backup';
    const name = path.basename(String(url.searchParams.get('file') || '').trim());
    if (!name) return sendJSON(res, 400, { error: '缺少文件名' });
    const full = path.join(taskOutDir(kind), name);
    if (!fs.existsSync(full)) return sendJSON(res, 404, { error: '文件不存在' });
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
    });
    fs.createReadStream(full).pipe(res);
    return true;
  }

  if (method === 'GET' && pathname === '/api/admin/open-folder') {
    const me = requireAdmin(req);
    if (requireSuper(me)) return sendJSON(res, 403, { error: '仅超级管理员可操作' });
    const kind = url.searchParams.get('kind') === 'report' ? 'report' : 'backup';
    const dir = taskOutDir(kind);
    try {
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const safe = String(dir).replace(/[\\/]+$/, '');
      const cmd = process.platform === 'win32'
        ? `explorer "${safe}"`
        : process.platform === 'darwin' ? `open "${safe}"`
        : `xdg-open "${safe}"`;
      exec(cmd, (err) => { if (err) console.error('[!] 打开文件夹失败:', err.message); });
      return sendJSON(res, 200, { ok: true, dir });
    } catch (e) {
      return sendJSON(res, 500, { error: '打开文件夹失败：' + (e.message || e) });
    }
  }

  if (method === 'GET' && pathname === '/api/admin/tournament-report') {
    const me = requireAdmin(req);
    if (!me) return sendJSON(res, 401, { error: '请先登录管理后台' });
    // 超管任意；店长仅可看其本店赛事报表
    if (!me.isSuperAdmin && me.role !== 'superadmin' && me.role !== 'owner' && !isStoreAdmin(me)) {
      return sendJSON(res, 403, { error: '仅超级管理员或分店管理员可查看比赛报表' });
    }
    const tid = (url.searchParams.get('tournamentId') || '').trim();
    const t = tournaments.find(x => x.id === tid);
    if (!t) return sendJSON(res, 400, { error: '比赛不存在（可能尚未同步到服务器）' });
    if (isStoreAdmin(me) && (t.storeId || MAIN_STORE_ID) !== (adminStoreIds(me)[0] || MAIN_STORE_ID)) {
      return sendJSON(res, 403, { error: '无权查看其他分店的比赛报表' });
    }
    // 该比赛相关流水（所有线上用户）
    const txs = [];
    for (const u of users) {
      (u.transactions || []).forEach(tx => {
        if (tx.tournamentId === tid) {
          txs.push({ ...tx, memberNo: u.memberNo || 0, nickname: u.nickname, phone: u.phone || '' });
        }
      });
    }
    txs.sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
    return sendJSON(res, 200, {
      ok: true,
      tournament: {
        id: t.id, name: t.name, status: t.status, tableSize: t.tableSize || 9,
        startingStack: t.startingStack, blindStructureName: t.blindStructureName || '',
        entryTickets: entryNeedTickets(t), rebuyTickets: t.rebuyTickets || 1, addonTickets: t.addonTickets || 1,
        payoutPlaces: t.payoutPlaces || 0, payoutTickets: t.payoutTickets || [], payoutMonthlyTickets: t.payoutMonthlyTickets || [], payoutPoints: t.payoutPoints || [], customRewards: t.customRewards || [], specialPrizes: t.specialPrizes || [],
        startTime: t.startTime || '', createdAt: t.createdAt || '', startedAt: t.startedAt || '', finishedAt: t.finishedAt || '',
        players: t.players || [], eliminationOrder: t.eliminationOrder || [],
        guarantee: t.guarantee || 0, buyIn: t.buyIn || 0,
      },
      transactions: txs,
    });
  }

  if (method === 'POST' && pathname === '/api/admin/recharge') {
    const body = await readBody(req, undefined, res);
    const me = requireAdmin(req);
    flowOperator = (me && me.username) || '系统'; // 操作人=当前管理员
    const result = apiAdminRecharge(body, me);
    if (result.error) return sendJSON(res, 400, { error: result.error });
    const target = users.find(u => u.id === body.userId);
    const amount = Math.floor(Number(body.amount));
    const _logStore = resolveStoreId(me, body.storeId);
    logOperation(me, 'recharge', {
      targetUser: target ? { id: target.id, nickname: target.nickname, memberNo: target.memberNo || 0 } : null,
      context: `给 ${target ? target.nickname + '（#' + formatMemberNo(target.memberNo || 0) + '）' : body.userId} 充值 ¥${body.amount}` + (storeNameById(_logStore) ? `（${storeNameById(_logStore)}）` : ''),
      meta: { amount: Number(body.amount), note: body.note || '', storeId: _logStore },
      storeId: _logStore,
    });
    // 大额充值实时告警超管（阈值可配，默认 ≥ 1000 元；开关关闭则不发送）
    if (amount >= largeOpCfg().rechargeAmount) {
      notifySuperAdminsLargeOp('大额充值', [
        `会员：${target ? target.nickname + '（#' + formatMemberNo(target.memberNo || 0) + '）' : (body.userId || '未知')}`,
        `充值金额：¥${amount}`,
        `备注：${body.note || '无'}`,
      ], (me && me.username) || '系统').catch(() => {});
    }
    return sendJSON(res, 200, { ok: true, ...result });
  }

  if (method === 'POST' && pathname === '/api/admin/deduct-balance') {
    const body = await readBody(req, undefined, res);
    const me = requireAdmin(req);
    flowOperator = (me && me.username) || '系统'; // 操作人=当前管理员
    const result = apiAdminDeductBalance(body, me);
    if (result.error) return sendJSON(res, 400, { error: result.error });
    const target = users.find(u => u.id === body.userId);
    const _logStore = resolveStoreId(me, body.storeId);
    logOperation(me, 'deduct_balance', {
      targetUser: target ? { id: target.id, nickname: target.nickname, memberNo: target.memberNo || 0 } : null,
      context: `扣减 ${target ? target.nickname + '（#' + formatMemberNo(target.memberNo || 0) + '）' : body.userId} 的余额 ¥${body.amount}` + (storeNameById(_logStore) ? `（${storeNameById(_logStore)}）` : ''),
      meta: { amount: Number(body.amount), deducted: result.deducted, note: body.note || '', storeId: _logStore },
      storeId: _logStore,
    });
    return sendJSON(res, 200, { ok: true, ...result });
  }

  if (method === 'POST' && pathname === '/api/admin/issue-ticket') {
    const body = await readBody(req, undefined, res);
    const me = requireAdmin(req);
    flowOperator = (me && me.username) || '系统'; // 操作人=当前管理员
    const result = apiAdminIssueTicket(body, me);
    if (result.error) return sendJSON(res, 400, { error: result.error });
    const target = users.find(u => u.id === body.userId);
    const kind = body.kind === 'monthly' ? 'monthly' : (body.kind === 'champion' ? 'champion' : 'ticket');
    const label = kind === 'monthly' ? '月票' : (kind === 'champion' ? '冠军卡' : '门票');
    const action = kind === 'monthly' ? 'issue_monthly_ticket' : (kind === 'champion' ? 'issue_champion_card' : 'issue_ticket');
    const count = Math.floor(Number(body.count));
    const _logStore = resolveStoreId(me, body.storeId);
    logOperation(me, action, {
      targetUser: target ? { id: target.id, nickname: target.nickname, memberNo: target.memberNo || 0 } : null,
      context: `给 ${target ? target.nickname + '（#' + formatMemberNo(target.memberNo || 0) + '）' : body.userId} 送${label} ${body.count} 张` + (kind === 'ticket' && storeNameById(_logStore) ? `（${storeNameById(_logStore)}）` : ''),
      meta: { count: Number(body.count), note: body.note || '', storeId: _logStore },
      storeId: _logStore,
    });
    // 大额发门票实时告警超管（阈值可配，默认 ≥ 10 张，含月票 / 冠军卡同口径；开关关闭则不发送）
    if (count >= largeOpCfg().ticketCount) {
      notifySuperAdminsLargeOp('大额发放门票', [
        `会员：${target ? target.nickname + '（#' + formatMemberNo(target.memberNo || 0) + '）' : (body.userId || '未知')}`,
        `发放内容：${count} 张${label}`,
        `备注：${body.note || '无'}`,
      ], (me && me.username) || '系统').catch(() => {});
    }
    return sendJSON(res, 200, { ok: true, ...result });
  }

  if (method === 'POST' && pathname === '/api/admin/deduct-ticket') {
    const body = await readBody(req, undefined, res);
    const me = requireAdmin(req);
    flowOperator = (me && me.username) || '系统'; // 操作人=当前管理员
    const result = apiAdminDeductTicket(body, me);
    if (result.error) return sendJSON(res, 400, { error: result.error });
    const target = users.find(u => u.id === body.userId);
    const kind = body.kind === 'monthly' ? 'monthly' : (body.kind === 'champion' ? 'champion' : 'ticket');
    const label = kind === 'monthly' ? '月票' : (kind === 'champion' ? '冠军卡' : '门票');
    const action = kind === 'monthly' ? 'deduct_monthly_ticket' : (kind === 'champion' ? 'deduct_champion_card' : 'deduct_ticket');
    const _logStore = resolveStoreId(me, body.storeId);
    logOperation(me, action, {
      targetUser: target ? { id: target.id, nickname: target.nickname, memberNo: target.memberNo || 0 } : null,
      context: `扣减 ${target ? target.nickname + '（#' + formatMemberNo(target.memberNo || 0) + '）' : body.userId} 的${label} ${result.deducted} 张${body.note ? '（' + body.note + '）' : ''}` + (kind === 'ticket' && storeNameById(_logStore) ? `（${storeNameById(_logStore)}）` : ''),
      meta: { deducted: result.deducted, note: body.note || '', storeId: _logStore },
      storeId: _logStore,
    });
    return sendJSON(res, 200, { ok: true, ...result });
  }

  if (method === 'POST' && pathname === '/api/admin/invitation-issue') {
    const body = await readBody(req, undefined, res);
    const me = requireAdmin(req);
    if (!me) return sendJSON(res, 401, { error: '请先登录' });
    flowOperator = (me && me.username) || '系统';
    const user = users.find(u => u.id === body.userId);
    if (!user) return sendJSON(res, 400, { error: '用户不存在' });
    const tid = String(body.tournamentId || '');
    const note = String(body.note || '').trim();
    if (userUnusedInvitation(user, tid)) {
      return sendJSON(res, 400, { error: `「${user.nickname}」已持有本场邀请赛的未使用邀请函，请勿重复发放` });
    }
    const inv = {
      id: 'inv_' + Date.now() + '_' + Math.random().toString(36).substr(2, 6),
      code: genServerInviteCode(),
      tid,
      tname: String(body.tname || '邀请赛'),
      issuedBy: (me && me.username) || '管理员',
      note,
      issuedAt: new Date().toISOString(),
      used: false, usedAt: null, usedTid: null,
    };
    if (!Array.isArray(user.invitations)) user.invitations = [];
    user.invitations.push(inv);
    addUserTransaction(user, { type: 'invitation_issue', amount: 0, ticketCount: 0, assetType: ASSET_TYPE.GLOBAL_INVITATION, bizType: BIZ_TYPE.MANUAL, ledgerRows: [{ assetType: ASSET_TYPE.GLOBAL_INVITATION, delta: 1 }], desc: `管理员发放邀请函「${inv.tname}」（邀请码 ${inv.code}）${note ? '·' + note : ''}`, tournamentId: tid });
    logOperation(me, 'invitation_issue', {
      targetUser: { id: user.id, nickname: user.nickname, memberNo: user.memberNo || 0 },
      context: `给 ${user.nickname}（#${formatMemberNo(user.memberNo || 0)}）发放「${inv.tname}」邀请函（邀请码 ${inv.code}）`,
      meta: { tournamentId: tid, note },
    });
    saveUsers();
    broadcastAccountUpdated();
    return sendJSON(res, 200, { ok: true, invitation: inv, user: adminScopedUser(me, user) });
  }
  if (method === 'POST' && pathname === '/api/admin/invitation-revoke') {
    const body = await readBody(req, undefined, res);
    const me = requireAdmin(req);
    if (!me) return sendJSON(res, 401, { error: '请先登录' });
    flowOperator = (me && me.username) || '系统';
    const user = users.find(u => u.id === body.userId);
    if (!user) return sendJSON(res, 400, { error: '用户不存在' });
    const inv = (user.invitations || []).find(x => x.id === body.invitationId);
    if (!inv) return sendJSON(res, 400, { error: '邀请函不存在' });
    if (inv.used) return sendJSON(res, 400, { error: '该邀请函已被使用（报名消耗），无法撤回' });
    user.invitations = (user.invitations || []).filter(x => x.id !== body.invitationId);
    addUserTransaction(user, { type: 'invitation_refund', amount: 0, ticketCount: 0, assetType: ASSET_TYPE.GLOBAL_INVITATION, bizType: BIZ_TYPE.MANUAL, ledgerRows: [{ assetType: ASSET_TYPE.GLOBAL_INVITATION, delta: -1 }], desc: `管理员撤回邀请函「${inv.tname || ''}」（邀请码 ${inv.code}）`, tournamentId: inv.tid });
    logOperation(me, 'invitation_revoke', {
      targetUser: { id: user.id, nickname: user.nickname, memberNo: user.memberNo || 0 },
      context: `撤回 ${user.nickname} 的邀请函「${inv.tname || ''}」（邀请码 ${inv.code}）`,
      meta: { note: String(body.note || '') },
    });
    saveUsers();
    broadcastAccountUpdated();
    return sendJSON(res, 200, { ok: true, user: adminScopedUser(me, user) });
  }

  // 管理端保存系统配置（门票价格 / 俱乐部名称 → config.json + 广播 config_updated）
  if (method === 'POST' && (pathname === '/api/admin/config' || pathname === '/api/admin/ticket-price')) {
    const body = await readBody(req, undefined, res);
    const me = requireAdmin(req);
    if (!me.isSuperAdmin && me.role !== 'superadmin' && me.role !== 'owner') {
      return sendJSON(res, 403, { error: '仅超级管理员可修改系统配置' });
    }
    const result = apiAdminSetConfig(body);
    if (result.error) return sendJSON(res, 400, { error: result.error });
    logOperation(me, 'update_config', { context: `更新系统配置（门票 ¥${result.ticketPrice} / 俱乐部「${result.clubName}」）` });
    return sendJSON(res, 200, { ok: true, ...result });
  }

  // 选手风采管理（仅超管）：GET 查询 / POST 整表同步（管理端为权威端，服务端只读镜像给选手端）
  if (method === 'GET' && pathname === '/api/admin/showcase') {
    const me = requireAdmin(req);
    // 后台 <img>/<video> 无法带 X-API-Key 头 → 对站内素材地址补 ?apikey=（与选手端 /api/showcase 同口径）
    const _key = getApiKey();
    const _withKey = (u) => { const s = String(u || ''); if (!s || !_key || s.indexOf('/api/notice-file/') !== 0) return s; return s + (s.indexOf('?') >= 0 ? '&' : '?') + 'apikey=' + encodeURIComponent(_key); };
    const items = (showcase.items || []).map(it => {
      const o = Object.assign({}, it);
      o.photo = _withKey(o.photo);
      o.video = _withKey(o.video);
      return o;
    });
    return sendJSON(res, 200, { ok: true, enabled: !!showcase.enabled, items });
  }
  if (method === 'POST' && pathname === '/api/admin/showcase') {
    // 风采整表同步：照片为 dataURL（单张 ≤400KB），整体放宽到 16MB，避免多张照片触发 413
    const body = await readBody(req, 16 * 1024 * 1024, res);
    const me = requireAdmin(req);
    if (!me.isSuperAdmin && me.role !== 'superadmin' && me.role !== 'owner') {
      return sendJSON(res, 403, { error: '仅超级管理员可管理选手风采' });
    }
    if (body.enabled !== undefined) showcase.enabled = !!body.enabled;
    if (body.items !== undefined) {
      const list = Array.isArray(body.items) ? body.items : [];
      // 校验照片体积（dataURL base64）：单张 ≤ 400KB，避免 JSON 文件过大
      for (const it of list) {
        const photo = it && typeof it.photo === 'string' ? it.photo : '';
        if (photo.startsWith('data:') && photo.length > 400 * 1024) {
          return sendJSON(res, 400, { error: '选手照片过大，请压缩后再上传（单张 ≤400KB）' });
        }
      }
      showcase.items = list.slice(0, 200).map(it => {
        const o = it && typeof it === 'object' ? it : {};
        // 视频只接受 http(s) 或站内素材地址（/api/notice-file/...），避免 javascript: 等注入
        const video = typeof o.video === 'string' ? o.video.trim().slice(0, 500) : '';
        // 落库前剥掉展示用的 ?apikey=（apikey 会轮换，不该持久化）；只处理站内 /api/ 地址
        const stripKey = (u) => (/^\/api\//.test(String(u || '')) ? String(u).split('?')[0] : String(u || ''));
        return {
          id: o.id || genId('sc'),
          name: String(o.name || '').trim().slice(0, 40),
          photo: showcasePhotoToFile(stripKey(typeof o.photo === 'string' ? o.photo : '')),
          // 风采视频：上传后为 /api/notice-file/<id>，也支持直接粘贴外链
          video: /^(https?:\/\/|\/api\/)/i.test(video) ? stripKey(video) : '',
          tags: Array.isArray(o.tags) ? o.tags.map(t => String(t).trim()).filter(Boolean).slice(0, 8) : [],
          slogan: String(o.slogan || '').trim().slice(0, 80),
          achievements: Array.isArray(o.achievements) ? o.achievements.map(a => String(a).trim()).filter(Boolean).slice(0, 10) : [],
          // 视频播放样式 / 展示方式（后台可配）：auto=进入自动播放；click=封面点击播放；loop=循环；muted=静音
          videoMode: o.videoMode === 'click' ? 'click' : 'auto',
          videoLoop: !!o.videoLoop,
          videoMuted: !!o.videoMuted,
          order: Number(o.order) || 0,
        };
      }).filter(x => x.name || x.photo || x.video);
    }
    saveJSON(SHOWCASE_FILE, showcase);
    broadcast({ type: 'config_updated', config: { ticketPrice: serverConfig.ticketPrice, clubName: serverConfig.clubName || '', soundType: serverConfig.soundType || 'ding', logo: serverConfig.logo || '', showcaseEnabled: !!showcase.enabled } });
    logOperation(me, 'update_showcase', { context: `更新选手风采（${showcase.enabled ? '已开启' : '已关闭'} · ${showcase.items.length} 位选手）` });
    return sendJSON(res, 200, { ok: true, enabled: !!showcase.enabled, count: showcase.items.length });
  }

  // 免票白名单镜像（仅管理员）：GET 查询 / POST 整表同步（管理端为权威端，服务器仅用于线上选手报名校验）
  if (method === 'GET' && pathname === '/api/admin/whitelist') {
    const me = requireAdmin(req);
    return sendJSON(res, 200, { ok: true, whitelist: serverConfig.whitelist || [] });
  }
  if (method === 'POST' && pathname === '/api/admin/whitelist-sync') {
    const body = await readBody(req, undefined, res);
    const me = requireAdmin(req);
    if (!me || !(me.isSuperAdmin || me.role === 'superadmin' || me.role === 'owner')) {
      return sendJSON(res, 403, { error: '仅超级管理员可设置免票白名单' });
    }
    const list = Array.isArray(body.whitelist) ? body.whitelist : null;
    if (!list) return sendJSON(res, 400, { error: 'whitelist 需为数组' });
    // 归一化：补齐缺失的 id / memberSource / types。缺 id 的条目在电脑端无法编辑与删除，
    // 缺 memberSource 会被误判为「本地会员」；缺 types 的旧条目保留兼容语义（全部可免赛事类型）。
    const normalized = list
      .filter(e => e && typeof e === 'object')
      .map(e => {
        const o = { ...e };
        if (!o.id) o.id = genId('wl');
        if (!o.memberSource) o.memberSource = String(o.memberId || '').startsWith('u_') ? 'server' : 'local';
        o.types = normalizeWhitelistTypes(o.types);
        return o;
      });
    serverConfig.whitelist = normalized;
    saveJSON(CONFIG_FILE, serverConfig);
    logOperation(me, 'whitelist_sync', { context: `同步免票白名单（共 ${normalized.length} 条）` });
    // 广播给其它端（电脑端后台据此拉取，保证多端白名单一致）；origin 用于发起端忽略自己触发的回声
    broadcast({ type: 'whitelist_updated', count: normalized.length, origin: body.clientId || '', _from: 'http' });
    return sendJSON(res, 200, { ok: true, count: normalized.length });
  }

  // 管理员代操作（针对线上注册用户）：报名 / Rebuy / Addon / 退赛（自动扣费/退款）
  if (method === 'POST' && pathname === '/api/admin/signup') {
    const body = await readBody(req, undefined, res);
    const me = requireAdmin(req);
    flowOperator = (me && me.username) || '系统'; // 操作人=当前管理员
    const user = users.find(u => u.id === body.userId);
    if (!user) return sendJSON(res, 400, { error: '用户不存在' });
    const result = apiSignup(user, { tournamentId: body.tournamentId, paymentMethod: body.paymentMethod }, me);
    if (result.error) return sendJSON(res, 400, { error: result.error });
    const latest = (user.transactions || []).find(tx => (tx.type === 'ticket_use' || tx.type === 'signup') && tx.tournamentId === body.tournamentId && !/管理员代操作/.test(tx.desc || ''));
    if (latest) latest.desc = (latest.desc || '') + '（管理员代操作）';
    saveUsers();
    logOperation(me, 'admin_signup', {
      targetUser: { id: user.id, nickname: user.nickname, memberNo: user.memberNo || 0 },
      context: `代报名：${user.nickname} 报名「${tournamentNameById(body.tournamentId)}」`,
    });
    return sendJSON(res, 200, { ok: true, ...result });
  }

  if (method === 'POST' && pathname === '/api/admin/rebuy') {
    const body = await readBody(req, undefined, res);
    const me = requireAdmin(req);
    flowOperator = (me && me.username) || '系统'; // 操作人=当前管理员
    const user = users.find(u => u.id === body.userId);
    if (!user) return sendJSON(res, 400, { error: '用户不存在' });
    const result = apiRebuy(user, { tournamentId: body.tournamentId }, me);
    if (result.error) return sendJSON(res, 400, { error: result.error });
    const latest = (user.transactions || []).find(tx => tx.type === 'rebuy' && tx.tournamentId === body.tournamentId && !/管理员代操作/.test(tx.desc || ''));
    if (latest) latest.desc = (latest.desc || '') + '（管理员代操作）';
    saveUsers();
    logOperation(me, 'admin_rebuy', {
      targetUser: { id: user.id, nickname: user.nickname, memberNo: user.memberNo || 0 },
      context: `代 Rebuy：${user.nickname}`,
    });
    return sendJSON(res, 200, { ok: true, ...result });
  }

  if (method === 'POST' && pathname === '/api/admin/addon') {
    const body = await readBody(req, undefined, res);
    const me = requireAdmin(req);
    flowOperator = (me && me.username) || '系统'; // 操作人=当前管理员
    const user = users.find(u => u.id === body.userId);
    if (!user) return sendJSON(res, 400, { error: '用户不存在' });
    const result = apiAddon(user, { tournamentId: body.tournamentId }, me);
    if (result.error) return sendJSON(res, 400, { error: result.error });
    const latest = (user.transactions || []).find(tx => tx.type === 'addon' && tx.tournamentId === body.tournamentId && !/管理员代操作/.test(tx.desc || ''));
    if (latest) latest.desc = (latest.desc || '') + '（管理员代操作）';
    saveUsers();
    logOperation(me, 'admin_addon', {
      targetUser: { id: user.id, nickname: user.nickname, memberNo: user.memberNo || 0 },
      context: `代 Addon：${user.nickname}`,
    });
    return sendJSON(res, 200, { ok: true, ...result });
  }

  if (method === 'POST' && pathname === '/api/admin/withdraw') {
    const body = await readBody(req, undefined, res);
    const me = requireAdmin(req);
    flowOperator = (me && me.username) || '系统'; // 操作人=当前管理员
    const user = users.find(u => u.id === body.userId);
    if (!user) return sendJSON(res, 400, { error: '用户不存在' });
    const result = apiWithdraw(user, { tournamentId: body.tournamentId }, me);
    if (result.error) return sendJSON(res, 400, { error: result.error });
    logOperation(me, 'admin_withdraw', {
      targetUser: { id: user.id, nickname: user.nickname, memberNo: user.memberNo || 0 },
      context: `代退赛：${user.nickname} 退出「${tournamentNameById(body.tournamentId)}」`,
    });
    return sendJSON(res, 200, { ok: true, ...result });
  }

  // 禁用 / 启用用户
  if (method === 'POST' && pathname === '/api/admin/set-user-status') {
    const body = await readBody(req, undefined, res);
    const me = requireAdmin(req);
    if (!me.isSuperAdmin && me.role !== 'superadmin' && me.role !== 'owner') {
      return sendJSON(res, 403, { error: '仅超级管理员可禁用/启用用户' });
    }
    const user = users.find(u => u.id === body.userId);
    if (!user) return sendJSON(res, 400, { error: '用户不存在' });
    const disabled = !!body.disabled;
    user.disabled = disabled;
    // 禁用时使 token 失效，强制重新登录
    // 服务器重启或重新启用后旧 token 仍然有效，「禁用即强制下线」失效。
    if (disabled) user.token = null;
    saveUsers();
    broadcastAccountUpdated();
    logOperation(me, disabled ? 'disable_user' : 'enable_user', {
      targetUser: { id: user.id, nickname: user.nickname, memberNo: user.memberNo || 0 },
      context: `${disabled ? '禁用' : '启用'}用户 ${user.nickname}（#${formatMemberNo(user.memberNo || 0)}）`,
    });
    return sendJSON(res, 200, { ok: true, user: adminScopedUser(me, user), disabled });
  }

  if (method === 'POST' && pathname === '/api/admin/reset-password') {
    const body = await readBody(req, undefined, res);
    const me = requireAdmin(req);
    const user = users.find(u => u.id === body.userId);
    if (!user) return sendJSON(res, 400, { error: '用户不存在' });
    const np = String(body.newPassword || '');
    if (np.length < 6) return sendJSON(res, 400, { error: '新密码至少 6 位' });
    user.passwordHash = hashPassword(np);
    user.token = null; // 强制重新登录
    saveUsers();
    logOperation(me, 'reset_user_password', {
      targetUser: { id: user.id, nickname: user.nickname, memberNo: user.memberNo || 0 },
      context: `重置用户「${user.nickname}」（#${formatMemberNo(user.memberNo || 0)}）的登录密码`,
    });
    broadcastAccountUpdated();
    return sendJSON(res, 200, { ok: true });
  }

  // 删除用户
  if (method === 'POST' && pathname === '/api/admin/delete-user') {
    const body = await readBody(req, undefined, res);
    const me = requireAdmin(req);
    if (!me.isSuperAdmin && me.role !== 'superadmin' && me.role !== 'owner') {
      return sendJSON(res, 403, { error: '仅超级管理员可删除用户' });
    }
    const idx = users.findIndex(u => u.id === body.userId);
    if (idx === -1) return sendJSON(res, 400, { error: '用户不存在' });
    const removed = users[idx];
    users.splice(idx, 1);
    _userByIdCache = null;
    // 级联清理：解除被删用户在比赛中的外键关联（保留参赛快照姓名，置空 memberId 避免孤儿引用）
    let tourChanged = false;
    tournaments.forEach(t => {
      if (!Array.isArray(t.players)) return;
      let changed = false;
      t.players = t.players.map(p => {
        if (p.memberId === removed.id) { changed = true; return { ...p, memberId: null }; }
        return p;
      });
      if (changed) tourChanged = true;
    });
    if (tourChanged) saveJSON(TOURNAMENTS_FILE, tournaments);
    // 级联清理：删除该用户遗留的充值订单（用户已不存在，订单无法再关联到任何人）
    const _orders = rechargeOrders();
    const _kept = _orders.filter(o => o.userId !== removed.id);
    if (_kept.length !== _orders.length) { rechargeOrdersCache = _kept; saveRechargeOrders(); }
    saveUsers();
    broadcastAccountUpdated();
    logOperation(me, 'delete_user', {
      targetUser: { id: removed.id, nickname: removed.nickname, memberNo: removed.memberNo || 0 },
      context: `删除用户 ${removed.nickname}（#${formatMemberNo(removed.memberNo || 0)}）`,
    });
    return sendJSON(res, 200, { ok: true });
  }

  // 数据重置（仅超管，confirm='RESET'）：business=清用户/流水/比赛/快照/镜像/日志（保留管理员与配置）；
  // all=另清管理员并恢复默认配置
  if (method === 'POST' && pathname === '/api/admin/reset-data') {
    const body = await readBody(req, undefined, res);
    const me = requireAdmin(req);
    if (!me) return sendJSON(res, 401, { error: '未登录或登录已失效' });
    if (!me.isSuperAdmin) return sendJSON(res, 403, { error: '仅超级管理员可重置数据' });
    const g = gateSuperTicket(req, me, body);
    if (!g.ok) return sendJSON(res, 403, { ok: false, needSuperAuth: true, error: g.error });
    if ((body.confirm || '') !== 'RESET') return sendJSON(res, 400, { error: '请二次确认（confirm=RESET）' });
    const mode = body.mode === 'all' ? 'all' : 'business';
    users = [];
    _userByIdCache = null;
    tournaments = [];
    tournamentHistory = {};
    operationLogs = [];
    localFlow = { members: [], transactions: [] };
    if (mode === 'all') {
      admins = [];
      // 后台入口已固定为 /admin（代码常量），不再写入随机 adminEntryPath
      serverConfig = { ticketPrice: 100, clubName: '', tagPresets: [] };
    }
    saveJSON(USERS_FILE, users);
    saveJSON(TOURNAMENTS_FILE, tournaments);
    saveJSON(TOURNAMENT_HISTORY_FILE, tournamentHistory);
    saveJSON(OPERATION_LOG_FILE, operationLogs);
    saveJSON(LOCAL_FLOW_FILE, localFlow);
    saveJSON(ADMIN_FILE, admins);
    saveJSON(CONFIG_FILE, serverConfig);
    // 通知所有在线端：数据已重置，请清空本地缓存并刷新（用 kind 字段避免与流水类型枚举混淆）
    broadcast({ kind: 'data_reset', mode });
    broadcastAccountUpdated();
    return sendJSON(res, 200, { ok: true, mode, cleared: ['users', 'tournaments', 'history', 'logs', 'flows'] });
  }

  // 管理端 HTTP 兜底镜像推送（WebSocket 断开时使用，保证比赛数据始终同步）
  if (method === 'POST' && pathname === '/api/admin/mirror') {
    const me = requireAdmin(req);
    const body = await readBody(req, undefined, res);
    const list = [];
    if (Array.isArray(body.tournaments)) list.push(...body.tournaments);
    if (body.data && body.data.id) list.push(body.data);
    list.forEach(t => {
      const existing = tournaments.find(x => x.id === t.id);
      if (!existing) {
        // 新比赛：归属门店由当前管理员身份决定（店长强制本店；超管用客户端指定或主店）
        t.storeId = resolveStoreId(me, t.storeId);
      } else if (isStoreAdmin(me)) {
        t.storeId = existing.storeId || resolveStoreId(me, t.storeId); // 店长只能操作本店比赛
      } else {
        t.storeId = t.storeId || existing.storeId || MAIN_STORE_ID;
      }
      upsertMirror(t);
    });
    // 支持删除同步（deletedIds 或单条 deletedId）
    const deletedIds = Array.isArray(body.deletedIds) ? body.deletedIds : (body.deletedId ? [body.deletedId] : []);
    deletedIds.forEach(id => deleteMirror(id));
    // 与 WebSocket 写路径保持一致：HTTP 兜底写入后同样广播，
    // 否则发起端断线时其它端（电脑端后台 / 大屏 / 选手端）不会刷新，造成跨端数据不一致。
    list.forEach(t => {
      const cur = tournaments.find(x => x.id === t.id);
      if (!cur) return;
      fillPlayerAvatars(cur);
      broadcast({ type: 'data_updated', tournamentId: cur.id, data: cur, _serverMirror: true, _from: 'http-mirror' });
    });
    if (body.data && body.data.id) activeIdMirror = body.data.id;
    if (body.activeId) activeIdMirror = body.activeId;
    deletedIds.forEach(id => {
      if (activeIdMirror === id) activeIdMirror = null;
      broadcast({ type: 'tournament_deleted', id, _from: 'http-mirror' });
    });
    return sendJSON(res, 200, { ok: true, mirrored: list.length, deleted: deletedIds.length });
  }

  if (method === 'GET' && pathname === '/api/health') {
    return sendJSON(res, 200, {
      ok: true, service: 'Poker Server', users: users.length,
      tournaments: tournaments.length, uptime: process.uptime(),
    });
  }

  // ══ /api/v1/asset 适配层（OpenAPI 3.0 对外契约）══════════════════════════════
  // 说明：复用现有领域逻辑（performConsume / applyAssetChange / 赛事奖励发放 / 报表 / 台账 / 操作日志），
  // 仅「对外命名 + 鉴权（Bearer）+ 门店作用域（X-Shop-Id）+ 统一响应（code/msg/data/requestId）」按契约实现。
  // 消费核销优先级沿用系统既有实现（门店余额 → 门店门票 → 周票 → 月票 → 邀请函）；与文档口径差异见交付说明。

  // 1) 用户资产查询（GET /api/v1/asset/user/asset/query）· X-Shop-Id 选店
  if (pathname === '/api/v1/asset/user/asset/query') {
    if (method !== 'GET') return v1Err(res, 405, 'Method Not Allowed');
    const me = v1UserByToken(req);
    if (!me) return v1Err(res, 401, '请先登录');
    const sid = String(req.headers['x-shop-id'] || req.headers['X-Shop-Id'] || '').trim() || MAIN_STORE_ID;
    const shopId = isActiveStore(sid) ? sid : MAIN_STORE_ID;
    return v1Send(res, {
      userId: me.id, nickname: me.nickname, shopId,
      shopBalance: getStoreBalance(me, shopId), shopTicket: getStoreTicket(me, shopId),
      globalWeekPass: Number(me.weekTicket) || 0, globalMonthPass: Number(me.monthlyTickets) || 0,
      globalInvite: countUnusedInvitations(me), globalChampionCard: Number(me.championCards) || 0,
    });
  }

  // 2) 用户门店充值（POST /api/v1/asset/user/recharge）· bizNo(outTradeNo) 幂等
  if (pathname === '/api/v1/asset/user/recharge') {
    if (method !== 'POST') return v1Err(res, 405, 'Method Not Allowed');
    const body = await readBody(req, undefined, res);
    const me = v1UserByToken(req);
    if (!me) return v1Err(res, 401, '请先登录');
    if (isDisabled(me)) return v1Err(res, 403, '账号已被禁用');
    if (!rechargeOn()) return v1Err(res, 403, '充值功能未开启');
    const cfg = rechargeCfg();
    const amount = Math.round((Number(body.amount != null ? body.amount : body.rechargeAmount) || 0) * 100) / 100;
    if (!(amount >= cfg.minAmount) || !(amount <= cfg.maxAmount)) {
      return v1Err(res, 400, `充值金额需在 ¥${cfg.minAmount} ~ ¥${cfg.maxAmount} 之间`);
    }
    const sid = String(body.shopId || req.headers['x-shop-id'] || '').trim() || MAIN_STORE_ID;
    if (!isActiveStore(sid)) return v1Err(res, 400, '所选门店不存在或已停用');
    const bizNo = String(body.bizNo || body.outTradeNo || '').trim().slice(0, 64);
    if (bizNo) {
      const dup = rechargeOrders().find(o => o.userId === me.id && (o.outTradeNo === bizNo || o.id === bizNo));
      if (dup) return v1Send(res, { orderId: dup.id, shopId: dup.storeId, amount: dup.amount, status: dup.status === 'paid' ? 'PAID' : 'WAIT_PAY', duplicate: true });
    }
    const channel = body.channel === 'alipay' ? 'alipay' : 'wechat';
    const order = {
      id: genId('ro'), userId: me.id, memberNo: me.memberNo, nickname: me.nickname,
      amount, channel, status: 'pending', storeId: sid, outTradeNo: bizNo || null,
      mode: 'mock', provider: 'mock', createdAt: new Date().toISOString(), paidAt: null,
    };
    rechargeOrders().unshift(order);
    saveRechargeOrders();
    logOperation(me, 'recharge_create', {
      targetUser: { id: me.id, nickname: me.nickname },
      context: `发起充值 ¥${amount}（${channel === 'wechat' ? '微信' : '支付宝'} · 模拟流程 · 订单 ${order.id}）`,
      meta: { orderId: order.id, channel, amount, mode: order.mode, status: order.status, storeId: sid, outTradeNo: bizNo || '' }, storeId: sid,
    });
    return v1Send(res, { orderId: order.id, shopId: sid, amount, channel, status: 'WAIT_PAY', payUrl: '' });
  }

  // 3) 后台消费核销校验（POST /api/v1/asset/admin/consume/check）· bizNo 幂等
  if (pathname === '/api/v1/asset/admin/consume/check') {
    if (method !== 'POST') return v1Err(res, 405, 'Method Not Allowed');
    const body = await readBody(req, undefined, res);
    const admin = v1AdminByToken(req);
    if (!admin) return v1Err(res, 401, '请先登录管理后台');
    const user = users.find(u => u.id === body.userId);
    if (!user) return v1Err(res, 400, '用户不存在');
    const sc = v1ScopeShop(admin, req, body);
    if (sc.error) return v1Err(res, sc.error, sc.message);
    const sid = sc.storeId;
    const r = performConsume(user, {
      storeId: sid, consumeCount: body.consumeCount, bizNo: body.bizNo,
      remark: body.remark, actor: admin.username, operatorType: 'admin', admin: admin || null,
    });
    if (r.error) {
      if (r.duplicate) return v1Send(res, { duplicate: true, bizNo: r.bizNo }, 409);
      return v1Err(res, r.status || 400, r.error);
    }
    logOperation(admin, 'consume_verify', {
      targetUser: { id: user.id, nickname: user.nickname, memberNo: user.memberNo || 0 },
      context: `消费核销 ${r.consumeCount}（${storeNameById(sid)} · 单号 ${r.bizNo}）`,
      meta: { bizNo: r.bizNo, consumeCount: r.consumeCount, detail: r.consumeDetail, storeId: sid }, storeId: sid,
    });
    return v1Send(res, {
      success: true, bizNo: r.bizNo, shopId: sid,
      consumeDetail: (r.consumeDetail || []).map(d => ({ assetType: v1AssetCode(d.assetTypeKey), assetTypeKey: d.assetTypeKey, usedNum: d.usedNum })),
      remain: {
        shopBalance: r.remainStoreBalance, shopTicket: r.remainStoreTicket,
        globalWeekPass: r.remainWeekTicket, globalMonthPass: r.remainMonthTicket, globalInvite: r.remainInvitation,
      },
    });
  }

  // 4) 后台资产调账（POST /api/v1/asset/admin/asset/adjust）· 超管二次验证 + bizNo 幂等
  if (pathname === '/api/v1/asset/admin/asset/adjust') {
    if (method !== 'POST') return v1Err(res, 405, 'Method Not Allowed');
    const body = await readBody(req, undefined, res);
    const me = v1AdminByToken(req);
    if (!me) return v1Err(res, 401, '请先登录管理后台');
    const user = users.find(u => u.id === body.userId);
    if (!user) return v1Err(res, 400, '用户不存在');
    const remark = String(body.remark || '').trim().slice(0, 200);
    if (!remark) return v1Err(res, 400, '请填写调账说明（必填）');
    const assetType = v1AssetFromCode(body.assetType);
    if (!assetType) return v1Err(res, 400, '资产类型无效（SHOP_BALANCE/SHOP_TICKET/GLOBAL_WEEK_PASS/GLOBAL_MONTH_PASS/GLOBAL_INVITE）');
    const delta = Math.round((Number(body.changeAmount) || 0) * 100) / 100;
    if (!delta) return v1Err(res, 400, '变动数值不能为 0');
    let _store = null;
    if (isStoreAssetType(assetType)) {
      const sc = v1ScopeShop(me, req, body);
      if (sc.error) return v1Err(res, sc.error, sc.message);
      _store = sc.storeId;
    }
    const g = gateSuperTicket(req, me, body);
    if (!g.ok) return v1Send(res, { needSuperAuth: true, message: g.error || '资产调账需超级管理员身份验证' }, 403);
    const bizId = String(body.bizNo || genId('adj'));
    const r = applyAssetChange(user, {
      storeId: _store, assetType, delta,
      bizType: BIZ_TYPE.MANUAL, bizId, remark,
      operator: me.username, operatorType: 'admin',
    });
    if (r.error) return v1Err(res, 400, r.error);
    if (r.duplicate) return v1Send(res, { duplicate: true, recordId: r.recordId || null, userId: user.id, assetType: v1AssetCode(assetType), changeAmount: 0 }, 200);
    addUserTransaction(user, {
      type: 'manual_adjust',
      amount: assetType === ASSET_TYPE.STORE_BALANCE ? delta : 0,
      ticketCount: assetType === ASSET_TYPE.STORE_BALANCE ? 0 : delta,
      storeId: _store || MAIN_STORE_ID, assetType, ledgerDone: true,
      desc: `人工调账 ${delta > 0 ? '+' : ''}${delta} ${assetTypeLabel(assetType)}（${remark}）`,
      operator: me.username,
    });
    saveUsers(); saveAssetRecords(); broadcastAccountUpdated();
    logOperation(me, 'manual_adjust_asset', {
      targetUser: { id: user.id, nickname: user.nickname, memberNo: user.memberNo || 0 },
      context: `人工调账 ${delta > 0 ? '+' : ''}${delta} ${assetTypeLabel(assetType)}（${remark}）`,
      meta: { assetType, assetTypeCode: assetTypeCode(assetType), changeAmount: delta, storeId: _store, remark, balanceAfter: readAssetValue(user, _store, assetType) },
      storeId: _store,
    });
    return v1Send(res, { success: true, recordId: r.recordId || null, userId: user.id, shopId: _store, assetType: v1AssetCode(assetType), assetTypeKey: assetType, changeAmount: delta, afterAmount: r.after });
  }

  // 5) 后台赛事奖励发放门票（POST /api/v1/asset/admin/match/rewardTicket）· eventId 幂等
  if (pathname === '/api/v1/asset/admin/match/rewardTicket') {
    if (method !== 'POST') return v1Err(res, 405, 'Method Not Allowed');
    const body = await readBody(req, undefined, res);
    const me = v1AdminByToken(req);
    if (!me) return v1Err(res, 401, '请先登录管理后台');
    const eventId = String(body.eventId || '').trim().slice(0, 64);
    if (!eventId) return v1Err(res, 400, '缺少 eventId');
    const sc = v1ScopeShop(me, req, body);
    if (sc.error) return v1Err(res, sc.error, sc.message);
    const sid = sc.storeId;
    const num = Math.floor(Number(body.rewardTicketNum));
    if (!(num > 0)) return v1Err(res, 400, '奖励门票数须为正整数');
    const ids = Array.from(new Set((Array.isArray(body.userIdList) ? body.userIdList : []).map(String).filter(Boolean)));
    if (!ids.length) return v1Err(res, 400, '获奖用户列表 userIdList 为空');
    const remark = String(body.remark || '').slice(0, 200) || `赛事 ${eventId} 奖励圈门票`;
    const successIds = [], failIds = [];
    ids.forEach(uid => {
      const u = users.find(x => x.id === uid);
      if (!u) { failIds.push(uid); return; }
      const rr = applyAssetChange(u, {
        storeId: sid, assetType: ASSET_TYPE.STORE_TICKET, delta: num,
        bizType: BIZ_TYPE.EVENT_REWARD, bizId: eventId, remark,
        operator: me.username, operatorType: 'admin',
      });
      if (rr.error) { failIds.push(uid); return; }
      if (!rr.duplicate) {
        addUserTransaction(u, {
          type: 'ticket_award', amount: 0, ticketCount: num, storeId: sid,
          assetType: ASSET_TYPE.STORE_TICKET, bizType: BIZ_TYPE.EVENT_REWARD, bizId: eventId, ledgerDone: true,
          desc: `${remark}（${storeNameById(sid)}）`, tournamentId: eventId,
        });
      }
      successIds.push(uid); // 已发放过视为成功（幂等语义）
    });
    saveUsers(); saveAssetRecords(); broadcastAccountUpdated();
    console.log(`[i] v1 赛事奖励发放: event=${eventId} store=${sid} 成功 ${successIds.length} / 失败 ${failIds.length}`);
    return v1Send(res, { success: failIds.length === 0, successCount: successIds.length, failUserIdList: failIds, shopId: sid, rewardTicketNum: num, eventId });
  }

  // 6) 后台资产流水分页（GET /api/v1/asset/admin/flow/page）· 店长自动注入本店 OR 全局
  if (pathname === '/api/v1/asset/admin/flow/page') {
    if (method !== 'GET') return v1Err(res, 405, 'Method Not Allowed');
    const me = v1AdminByToken(req);
    if (!me) return v1Err(res, 401, '请先登录管理后台');
    const sp = url.searchParams;
    const mine = isStoreAdmin(me) ? adminStoreIds(me) : null;
    let rows = mine ? assetRecords.filter(r => !r.storeId || mine.indexOf(r.storeId) >= 0) : assetRecords.slice();
    const uid = sp.get('userId') || ''; if (uid) rows = rows.filter(r => r.userId === uid);
    const at = sp.get('assetType') || ''; if (at) { const t = v1AssetFromCode(at) || at; rows = rows.filter(r => r.assetType === t || String(r.assetTypeCode) === String(assetTypeCode(t))); }
    const bt = sp.get('bizType') || ''; if (bt) rows = rows.filter(r => r.bizType === bt);
    const from = sp.get('startTime') || '', to = sp.get('endTime') || '';
    if (from) { const t0 = Date.parse(from); if (!isNaN(t0)) rows = rows.filter(r => Date.parse(r.ts) >= t0); }
    if (to) { const t1 = Date.parse(to); if (!isNaN(t1)) rows = rows.filter(r => Date.parse(r.ts) <= t1); }
    const pageNum = Math.max(1, parseInt(sp.get('pageNum') || sp.get('page') || '1', 10) || 1);
    const pageSize = Math.min(200, Math.max(1, parseInt(sp.get('pageSize') || '50', 10) || 50));
    return v1Send(res, {
      total: rows.length, pageNum, pageSize,
      scope: mine ? { shopIds: mine, isStoreAdmin: true } : { isStoreAdmin: false },
      list: rows.slice((pageNum - 1) * pageSize, pageNum * pageSize).map(v1LedgerOut),
    });
  }

  // 7) 后台分店日报表（GET /api/v1/asset/admin/report/shop/day）· 以资产台账为准
  if (pathname === '/api/v1/asset/admin/report/shop/day') {
    if (method !== 'GET') return v1Err(res, 405, 'Method Not Allowed');
    const me = v1AdminByToken(req);
    if (!me) return v1Err(res, 401, '请先登录管理后台');
    const sp = url.searchParams;
    const mine = isStoreAdmin(me) ? adminStoreIds(me) : null;
    let sid = '';
    if (mine) sid = mine[0] || MAIN_STORE_ID;
    else { sid = String(sp.get('shopId') || req.headers['x-shop-id'] || ''); if (sid && !stores.some(s => s.id === sid)) return v1Err(res, 400, '门店不存在'); }
    let fromTs = NaN, toTs = NaN;
    const dayStr = sp.get('day') || sp.get('date') || '';
    if (dayStr) { const d0 = new Date(dayStr + 'T00:00:00'); const d1 = new Date(dayStr + 'T23:59:59.999'); if (!isNaN(d0.getTime())) { fromTs = d0.getTime(); toTs = d1.getTime(); } }
    const f2 = sp.get('startTime') || '', t2 = sp.get('endTime') || '';
    if (f2) fromTs = Date.parse(f2) || fromTs;
    if (t2) toTs = Date.parse(t2) || toTs;
    const reports = buildStoreFinanceReport(sid || '', fromTs, toTs);
    const map = r => ({
      shopId: r.storeId, shopName: r.storeName,
      rechargeTotal: r.rechargeTotal, sellStoreTicketTotal: r.sellStoreTicketTotal, grantStoreTicketTotal: r.grantStoreTicketTotal,
      eventRewardTicketTotal: r.eventRewardTicketTotal, consumeStoreBalanceTotal: r.consumeStoreBalanceTotal,
      consumeStoreTicketTotal: r.consumeStoreTicketTotal, consumeWeekTicketTotal: r.consumeWeekTicketTotal,
      consumeMonthTicketTotal: r.consumeMonthTicketTotal, consumeInvitationTotal: r.consumeInvitationTotal,
      refundAmount: r.refundAmount, refundTicket: r.refundTicket,
    });
    return v1Send(res, sid ? (map(reports[0] || {})) : { shops: reports.map(map), shopCount: reports.length });
  }

  // 8) 后台操作审计日志分页（GET /api/v1/asset/admin/sysOperateLog/page）· 店长仅看本人
  if (pathname === '/api/v1/asset/admin/sysOperateLog/page') {
    if (method !== 'GET') return v1Err(res, 405, 'Method Not Allowed');
    const me = v1AdminByToken(req);
    if (!me) return v1Err(res, 401, '请先登录管理后台');
    const sp = url.searchParams;
    const isSuper = !!(me.isSuperAdmin || me.role === 'superadmin' || me.role === 'owner');
    let logs = isSuper ? operationLogs : operationLogs.filter(l => l.adminId === me.id);
    const adminUserId = sp.get('adminUserId') || ''; if (adminUserId && isSuper) logs = logs.filter(l => l.adminId === adminUserId);
    const targetUserId = sp.get('targetUserId') || ''; if (targetUserId) logs = logs.filter(l => l.targetUser && l.targetUser.id === targetUserId);
    const targetShopId = sp.get('targetShopId') || sp.get('shopId') || ''; if (targetShopId && isSuper) logs = logs.filter(l => (l.storeId || '') === targetShopId);
    const operationType = sp.get('operationType') || ''; if (operationType) logs = logs.filter(l => l.action === operationType);
    const from = sp.get('startTime') || '', to = sp.get('endTime') || '';
    if (from) { const t0 = Date.parse(from); if (!isNaN(t0)) logs = logs.filter(l => Date.parse(l.ts) >= t0); }
    if (to) { const t1 = Date.parse(to); if (!isNaN(t1)) logs = logs.filter(l => Date.parse(l.ts) <= t1); }
    const pageNum = Math.max(1, parseInt(sp.get('pageNum') || sp.get('page') || '1', 10) || 1);
    const pageSize = Math.min(200, Math.max(1, parseInt(sp.get('pageSize') || '50', 10) || 50));
    return v1Send(res, {
      total: logs.length, pageNum, pageSize, scope: isSuper ? 'all' : 'self',
      list: logs.slice((pageNum - 1) * pageSize, pageNum * pageSize).map(l => ({
        logId: l.id, adminUserId: l.adminId, adminName: l.adminUsername || '-',
        operationType: l.action, targetShopId: l.storeId || null, targetUserId: (l.targetUser && l.targetUser.id) || null,
        requestParamJson: l.meta ? JSON.stringify(l.meta) : '', ipAddress: l.ip || '',
        operateResult: 1, remark: l.details || '', createTime: l.ts,
        operatorType: l.operatorType || 'admin', channel: l.channel || '',
      })),
    });
  }

  return sendJSON(res, 404, { error: 'API Not Found' });
  });
}

function requestHandler(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (url.pathname.startsWith('/api/')) {
    // 本机优雅停机接口：用 runtime.json 里的独立 stopToken 鉴权，不走 API Key（托盘拿不到加密后的 Key）
    if (url.pathname === '/api/internal/stop') {
      const ip = normalizeClientIp((req.socket && req.socket.remoteAddress) || '');
      if (ip !== '127.0.0.1' && ip !== '::1') return sendJSON(res, 403, { error: '仅允许本机调用' });
      return handleAPI(req, res, url).catch(() => { try { res.end(); } catch (e) {} });
    }
    // API Key 网关：公网部署时拒绝无 key / 错 key 的调用
    if (!checkApiKey(req, url)) {
      // apiKeyChanged: 前端据此判断「页面里的 Key 已过期（例如刚恢复过备份）」→ 自动刷新页面拿新 Key，
      // 而不是把它误报成「无法连接服务器」。
      return sendJSON(res, 401, { error: '未授权：缺少或无效的 API Key', apiKeyInvalid: true });
    }
    handleAPI(req, res, url).catch(err => {
      // 请求体过大等客户端错误按原状态码回，其余统一 500；已发过响应头就不再重复写（否则 Node 抛 ERR_HTTP_HEADERS_SENT）
      const code = Number(err && err.statusCode) || 500;
      if (code >= 500) console.error('[!] API 错误:', err && err.message);
      if (res.headersSent) { try { res.end(); } catch (e) { /* ignore */ } return; }
      sendJSON(res, code, { error: code === 413 ? (err.message || '请求体过大') : '服务器内部错误' });
    });
  } else {
    serveStatic(req, res, url);
  }
}

const server = http.createServer(requestHandler);

// ─── WebSocket 服务 ───

// 抗压相关：限制单连接资源占用，避免慢连接 / 半开连接把内存与句柄耗光
// （keepAliveTimeout 必须小于 headersTimeout，否则 Node 会告警；requestTimeout 覆盖慢速大请求）
server.keepAliveTimeout = 15000;
server.headersTimeout = 20000;
server.requestTimeout = 120000;
server.maxHeadersCount = 100;

// WS 鉴权回调（http 与 https 两个监听共用）
function wssVerifyClient(info, cb) {
  const key = getApiKey();
  if (!key) return cb(true); // 开放模式
  try {
    const u = new URL(info.req.url, 'http://localhost');
    const q = u.searchParams.get('apikey') || u.searchParams.get('apiKey') || '';
    const h = (info.req.headers && (info.req.headers['x-api-key'] || info.req.headers['x_api_key'])) || '';
    if (key === String(q) || key === String(h)) return cb(true);
    return cb(false, 401, 'Unauthorized: invalid apikey');
  } catch (e) {
    return cb(false, 401, 'Unauthorized');
  }
}
const wss = new WebSocket.Server({ server, verifyClient: wssVerifyClient });
const clients = new Map(); // ws -> { role, id }

function broadcast(message, excludeWs) {
  const data = JSON.stringify({ ...message, _ts: Date.now() });
  let count = 0;
  for (const [clientWs, info] of clients) {
    if (clientWs !== excludeWs && clientWs.readyState === WebSocket.OPEN) {
      clientWs.send(data);
      count++;
    }
  }
  if (count > 0) {
    console.log(`[>] 广播: ${message.type || 'message'} -> ${count} 个客户端`);
  }
}

function broadcastAccountUpdated() {
  broadcast({ type: 'account_updated' });
}

wss.on('connection', (ws, req) => {
  const clientIp = req.socket.remoteAddress;
  const clientId = clientIp + ':' + Date.now();
  // 连接 URL ?token= 匹配管理员 token 才标记 authed（仅连接时判定，绝不信任客户端 register 消息，防伪造升级写权限）
  let role = 'unknown';
  let authed = false;
  try {
    const u = new URL(req.url, 'http://localhost');
    const tk = u.searchParams.get('token') || '';
    if (tk && admins.some(a => a.token === tk)) { role = 'admin'; authed = true; }
  } catch (e) { /* 忽略非法 URL */ }
  clients.set(ws, { role, authed, id: clientId });
  console.log(`[+] 新连接: ${clientIp} 角色=${role} 鉴权=${authed} (当前 ${clients.size} 个客户端)`);

  ws.on('message', (data) => {
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch (e) {
      return console.error('[!] 消息解析错误:', e.message);
    }
    if (!msg.type) return;

    const client = clients.get(ws);

    // 客户端注册角色（仅用于信息展示/同端 tab 区分；不可升级写权限 authed）
    if (msg.type === 'register') {
      if (!client.authed) client.role = msg.role || 'unknown';
      return;
    }

    // 写镜像操作仅经 token 鉴权的管理员连接可执行（防止任意客户端伪造广播污染服务器数据）
    const isWrite = msg.type === 'data_updated' || msg.type === 'members_updated' ||
                    msg.type === 'tournament_deleted' || msg.type === 'state_snapshot';
    if (isWrite && !client.authed) {
      console.log(`[!] 拒绝未鉴权写操作: ${msg.type} (${clientIp})`);
      return;
    }

    // 服务器侧维护镜像
    if (msg.type === 'data_updated' && msg.data && msg.data.id) {
      upsertMirror(msg.data);
      if (msg.tournamentId) activeIdMirror = msg.tournamentId;
    } else if (msg.type === 'members_updated') {
      membersMirror = Array.isArray(msg.members) ? msg.members : [];
    } else if (msg.type === 'tournament_deleted') {
      // 管理端删除比赛 → 同步删除镜像（选手端立即消失）
      deleteMirror(msg.id);
      if (activeIdMirror === msg.id) activeIdMirror = null;
    } else if (msg.type === 'state_snapshot') {
      if (Array.isArray(msg.tournaments)) {
        msg.tournaments.forEach(upsertMirror);
        // 管理端全量快照 → 对齐清理镜像中已删除的比赛
        alignMirror(msg.tournaments.map(t => t.id));
        if (msg.activeId) activeIdMirror = msg.activeId;
      }
      if (Array.isArray(msg.members)) membersMirror = msg.members;
    } else if (msg.type === 'tournament_changed') {
      if (msg.tournamentId) activeIdMirror = msg.tournamentId;
    }

    // 转发前补全头像，确保大屏/选手端看到的头像始终与账号资料一致
    // （无论来源端是否携带头像，转发消息都按 users 补齐，避免大屏只显示首字母）
    if (msg.type === 'data_updated' && msg.data) fillPlayerAvatars(msg.data);
    if (msg.type === 'state_snapshot' && Array.isArray(msg.tournaments)) {
      msg.tournaments.forEach(fillPlayerAvatars);
    }

    // 转发给其他客户端
    broadcast({ ...msg, _from: clientId }, ws);

    // 收到状态请求时：无论镜像是否为空都回复快照（带 _serverMirror 标记），
    // 保证新加入的大屏/选手端始终收到一次明确的同步状态（空列表也需同步，以清除陈旧数据）。
    if (msg.type === 'request_state') {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({
          type: 'state_snapshot',
          tournaments,
          activeId: activeIdMirror,
          members: membersMirror,
          _serverMirror: true,
        }));
      }
    }
  });

  ws.on('close', () => {
    const client = clients.get(ws);
    clients.delete(ws);
    console.log(`[-] 断开连接: ${client ? client.role : 'unknown'} (${clientIp}) (剩余 ${clients.size} 个客户端)`);
  });

  ws.on('error', (err) => {
    console.error('[!] 客户端错误:', err.message);
    clients.delete(ws);
  });

  ws.send(JSON.stringify({
    type: 'welcome',
    message: '已连接到综合服务器',
    clientId,
    serverTime: new Date().toISOString(),
  }));
});

// ─── 启动 ───

// 可选 HTTPS（443）：后台配置证书 / 私钥路径并开启后，与 HTTP 同进程并行监听；
// 未配置证书时完全不启动（保持纯 HTTP）。失败仅告警，不影响主服务。
let httpsStarted = false;
function startHttpsListener() {
  if (httpsStarted) return;
  httpsStarted = true;
  const h = serverConfig.https || {};
  if (!h.enabled || !httpsMod) return;
  const port = Math.max(1, Math.min(65535, parseInt(h.port, 10) || 443));
  try {
    if (!h.certPath || !h.keyPath) throw new Error('未配置证书 / 私钥路径');
    const opts = { cert: fs.readFileSync(h.certPath), key: fs.readFileSync(h.keyPath) };
    const hs = httpsMod.createServer(opts, requestHandler);
    new WebSocket.Server({ server: hs, verifyClient: wssVerifyClient });
    hs.on('error', (err) => console.error(`[!] HTTPS 监听失败（端口 ${port}）:`, err && err.message));
    hs.listen(port, BIND_HOST, () => console.log(`[i] HTTPS 已启用，监听端口 ${port}（https://<主机>:${port}）`));
  } catch (e) {
    console.error('[!] HTTPS 启动失败（不影响 HTTP 服务）:', e && e.message);
  }
}

// 连接健壮性：端口被占用（旧实例未退出/其他程序占用）时自动 +1 重试，最多尝试 21 个端口；
// 其他启动错误（权限不足等）打印明确诊断后退出，避免「静默连不上服务器」。
function printStartupBanner() {
  console.log('==========================================');
  console.log('  俱乐部赛事 - 综合服务器');
  console.log('==========================================');
  console.log('');
  console.log(`服务器已启动，监听端口 ${PORT}`);
  startHttpsListener();
  if (BIND_HOST === '127.0.0.1') {
    console.log('⚠️ 已回退到本机回环地址，仅本机浏览器可访问，局域网其他设备无法连接此地址');
  }
  if (PORT !== BASE_PORT) {
    if (portSwitchReason === 'EACCES') {
      console.log(`⚠️ 端口 ${BASE_PORT} 被系统/防火墙/安全软件保留（无权限绑定），已自动切换到 ${PORT}`);
    } else {
      console.log(`⚠️ 端口 ${BASE_PORT} 已被占用（可能有旧实例在运行），已自动切换到 ${PORT}`);
    }
    console.log('   如需固定端口，请关闭占用程序或设置环境变量 PORT（如 PORT=8080 PokerClub.exe）');
  }
  console.log(`静态根目录: ${ROOT}`);
  console.log('');
  console.log('访问入口:');
  const accessHost = (BIND_HOST === '127.0.0.1') ? '127.0.0.1' : (getLanIP() || '本机IP');
  console.log(`  选手端(入口): http://${accessHost}:${PORT}/        ← 域名直接访问即此页（未登录进登录页 / 已登录进用户中心）`);
  console.log(`  管理后台:     http://${accessHost}:${PORT}${ADMIN_PATH}      （登录页 ${ADMIN_PATH}/login）`);
  console.log(`  大屏:     http://${accessHost}:${PORT}/screen.html`);
  if (BIND_HOST !== '127.0.0.1') {
    const nets = os.networkInterfaces();
    console.log('');
    console.log('可用网络接口:');
    for (const name of Object.keys(nets)) {
      for (const net of nets[name]) {
        if (net.family === 'IPv4' && !net.internal) {
          console.log(`  ${name}: http://${net.address}:${PORT}`);
        }
      }
    }
  }
  console.log('');
  console.log(`已加载: ${users.length} 个注册用户, ${tournaments.length} 场比赛镜像`);
  _stMark('listening handler start');
  // 启动时补记历史成绩（已结束的比赛，幂等）；批量补记后统一落盘一次
  let _histDirty = false;
  tournaments.forEach(t => { if (recordTournamentHistory(t, { deferSave: true })) _histDirty = true; });
  if (_histDirty) {
    try { saveUsers(); } catch (e) {}
    try { saveJSON(TOURNAMENT_HISTORY_FILE, tournamentHistory); } catch (e) {}
  }
  _stMark('history backfill done');
  console.log('');
  console.log('按 Ctrl+C 停止服务器');
  // 通知启动器实际端口（launcher 据此打印地址并打开浏览器）
  if (typeof global.__pokerServerReady === 'function') global.__pokerServerReady(PORT);
}

// 端口冲突自动重试：server 与 wss 共用错误处理（ws 会转发 error），retrying 防双路重复触发。
// banner 不能传给 server.listen（Node 每次 listen 注册一次性 listening 监听，失败会遗留并在成功时全触发），
// 故 'listening' 只挂一次，tryListen 只发起监听。
let listenAttempt = 0;     // 已自动换端口次数（最多 MAX_PORT_RETRIES 次）
let hostIdx = 0;           // 绑定主机回退序号：0=0.0.0.0（全网/局域网），1=127.0.0.1（仅本机）
let retrying = false;
let fatalReported = false; // server/wss 双路错误只打印一次致命提示
let portSwitchReason = ''; // 'EADDRINUSE' | 'EACCES' | ''
let allInterfacesBlocked = false; // 0.0.0.0 与 127.0.0.1 均 EACCES 时置为 true
let eaccesStreak = 0;      // 连续 EACCES 被系统保留的端口数
const MAX_PORT_RETRIES = 50;
const EACCES_JUMP_THRESHOLD = 10;
const BIND_HOSTS = ['0.0.0.0', '127.0.0.1'];
let BIND_HOST = BIND_HOSTS[hostIdx];

function tryListen() {
  // 若已确定全网接口被拦截，直接尝试本机地址，避免每个端口重复失败两次
  if (allInterfacesBlocked && hostIdx === 0) {
    hostIdx = 1;
  }
  BIND_HOST = BIND_HOSTS[hostIdx];
  _stMark('before listen');
  server.listen(PORT, BIND_HOST);
}

// 换端口重试
function nextPort(reason) {
  if (listenAttempt >= MAX_PORT_RETRIES) return false;
  retrying = true;
  listenAttempt += 1;

  // 低位端口连续被系统保留时，跳跃到高位端口，避免在低保留区无限蹭
  if (reason === 'EACCES' && eaccesStreak >= EACCES_JUMP_THRESHOLD && PORT < 10000) {
    const oldPort = PORT;
    PORT = 19000 + Math.floor(Math.random() * 1000); // 19000-19999
    console.log(`[!] 低位端口 ${oldPort} 起连续 ${eaccesStreak} 次被系统保留，跳跃到高位端口 ${PORT} 继续尝试...`);
    eaccesStreak = 0; // 重置连续计数，给高位端口公平计数
  } else {
    PORT += 1;
  }

  process.env.PORT = String(PORT); // 供镜像/日志等引用处保持一致
  // 若已检测到所有接口被拦截，后续新端口直接尝试本机地址，减少重复失败
  hostIdx = allInterfacesBlocked ? 1 : 0;
  portSwitchReason = reason || 'EADDRINUSE';
  setTimeout(() => { retrying = false; tryListen(); }, 150);
  return true;
}

// 回退到本机回环地址
function fallbackHost(code) {
  if (hostIdx >= BIND_HOSTS.length - 1) return false;
  retrying = true;
  const prevHost = BIND_HOSTS[hostIdx];
  hostIdx += 1;
  const nextHost = BIND_HOSTS[hostIdx];
  console.log(`[!] 无法绑定 ${prevHost}:${PORT}（${code}），回退到本机地址 ${nextHost} ...`);
  setTimeout(() => { retrying = false; tryListen(); }, 150);
  return true;
}

// 探测某端口上是否已有「本程序的服务器」在跑：任何 HTTP 响应（含 401 鉴权失败）即视为是它。
// 另一个实例可能仍在引导中，故最多尝试 2 次（间隔 800ms），避免误判为「被其他软件占用」而换端口。
function probeOurServer(port, cb) {
  let tries = 0;
  const attempt = () => {
    tries += 1;
    let done = false;
    const finish = (ours) => {
      if (done) return;
      done = true;
      if (!ours && tries < 2) { setTimeout(attempt, 800); return; }
      cb(ours);
    };
    try {
      const req = http.get({ host: '127.0.0.1', port: port, path: '/api/admin/status', timeout: 1500 }, (res) => {
        res.resume();
        finish(true);
      });
      req.on('error', () => finish(false));
      req.setTimeout(1500, () => { try { req.destroy(); } catch (e) { /* ignore */ } finish(false); });
    } catch (e) { finish(false); }
  };
  attempt();
}

// 读取占用端口那台服务自己的构建号（X-Poker-Build）：用于判断是不是「旧版本」需要接管
function probeRemoteBuild(port, cb) {
  let done = false;
  const finish = (b) => { if (!done) { done = true; cb(b || ''); } };
  try {
    const req = http.get({ host: '127.0.0.1', port: port, path: '/', timeout: 1500 }, (res) => {
      const b = String(res.headers['x-poker-build'] || '');
      res.resume();
      finish(b);
    });
    req.on('error', () => finish(''));
    req.setTimeout(1500, () => { try { req.destroy(); } catch (e) { /* ignore */ } finish(''); });
  } catch (e) { finish(''); }
}

function handleListenError(err) {
  // 已成功监听后（运行期异常误触发）只记录，不再重试/退出
  if (server.listening) {
    console.error('[!] 服务器运行期错误:', err && err.message);
    return;
  }
  if (retrying || fatalReported) return;
  const code = err && err.code;

  // 1) 端口被占用：
  //    先判断占用者是不是「本程序的另一个实例」—— 是则本进程直接退出，绝不自动换端口。
  //    （实测事故：托盘在自己拉起的服务器还没监听完时就判定「未启动」又拉起一个实例，
  //      第二个实例撞上 EADDRINUSE 后自动 +1 蹭到 9091 —— 两个进程同时读写同一份数据。）
  if (code === 'EADDRINUSE') {
    eaccesStreak = 0; // 失败模式切换，重置 EACCES 连续计数
    probeOurServer(PORT, (ours) => {
      if (!ours) {
        console.log(`[!] 端口 ${PORT} 被其他程序占用，尝试 ${PORT + 1} ...`);
        if (!nextPort('EADDRINUSE')) fatalBindError(err);
        return;
      }
      // 占用者是本程序：若是**旧版本**仍在跑，就接管（优雅停机 → 必要时强杀 → 重新监听）。
      // 否则用户会一直看到旧界面，误以为「装了新版没变化」。
      const ourBuild = computeBuildId();
      probeRemoteBuild(PORT, (theirBuild) => {
        if (theirBuild && theirBuild !== ourBuild) {
          let pid = 0, stopToken = '';
          try {
            const rt = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'runtime.json'), 'utf8'));
            pid = Number(rt && rt.pid) || 0;
            stopToken = String((rt && rt.stopToken) || '');
          } catch (e) { /* ignore */ }
          console.log(`[i] 检测到旧版本仍在端口 ${PORT} 运行（${String(theirBuild).slice(-8)} → ${ourBuild.slice(-8)}），正在接管…`);
          const killIfAlive = () => {
            if (!pid || pid === process.pid) return;
            try { process.kill(pid); } catch (e) { try { process.kill(pid, 'SIGKILL'); } catch (e2) { /* ignore */ } }
          };
          // 先请它优雅停机（会先把数据落盘），1.2 秒后仍在就强杀
          try {
            if (stopToken) {
              const rq = http.request({ host: '127.0.0.1', port: PORT, path: '/api/internal/stop', method: 'POST', timeout: 800, headers: { 'x-stop-token': stopToken } }, (r2) => { r2.resume(); });
              rq.on('error', () => { /* ignore */ });
              rq.end();
            }
          } catch (e) { /* ignore */ }
          setTimeout(() => {
            killIfAlive();
            retrying = true;
            setTimeout(() => { retrying = false; tryListen(); }, 600);
          }, 1200);
          return;
        }
        console.log(`[i] 检测到本程序已有实例在端口 ${PORT} 运行，本进程退出（避免出现重复实例与数据竞争）。`);
        process.exit(0);
      });
    });
    return;
  }

  // 2) 权限不足（EACCES）：先回退到本机回环地址
  // （防火墙/杀毒只拦截全网绑定，或公司策略保留 0.0.0.0 时，至少保证本机可访问）
  if (code === 'EACCES' && hostIdx < BIND_HOSTS.length - 1) {
    fallbackHost(code);
    return;
  }

  // 本机地址也 EACCES = 端口被系统/防火墙整体保留 → 按端口不可用 +1 重试；连续出现则后续直接走 127.0.0.1
  if (code === 'EACCES' && hostIdx === BIND_HOSTS.length - 1) {
    eaccesStreak += 1;
    if (!allInterfacesBlocked) {
      allInterfacesBlocked = true;
      console.log('[!] 检测到全网接口与本机回环均被限制，后续端口将直接尝试本机地址。');
    }
    console.log(`[!] 端口 ${PORT} 被系统/安全软件保留（${code}），尝试 ${PORT + 1} ...`);
    if (!nextPort('EACCES')) fatalBindError(err);
    return;
  }

  // 4) 其它未知错误：打印明确指引并保持窗口，便于排查
  fatalBindError(err);
}

// 致命绑定错误：给出可操作指引，并等待用户按键后再退出，避免双击 exe 时窗口一闪而过
function fatalBindError(err) {
  if (fatalReported) return;
  fatalReported = true;
  retrying = true;
  console.error('\n[×] 服务器启动失败:', (err && (err.code || err.name)) || '未知错误', '-', err ? err.message : '');
  if (err && err.code === 'EADDRINUSE') {
    console.error('    端口 ' + PORT + ' 被占用且重试已达上限。请关闭占用程序后重试，或设置环境变量 PORT 更换端口（如 8080）。');
  } else if (err && err.code === 'EACCES') {
    console.error('    无权限绑定到该端口/网卡，常见原因：');
    console.error('      · 防火墙 / 杀毒软件拦截了该端口，或需要管理员权限');
    console.error('      · 该端口被系统或公司策略保留');
    console.error('    建议：以管理员身份运行，或设置环境变量 PORT 换一个端口（如 8080）。');
  }
  console.error('');
  console.error('    手动指定端口示例： PORT=8080 PokerClub.exe');
  console.error('');
  console.error('    按回车键退出（或等待 30 秒后自动退出）…');
  let _exited = false;
  const _exit = () => { if (_exited) return; _exited = true; process.exit(1); };
  try {
    process.stdin.resume();
    process.stdin.setEncoding('utf8');
    process.stdin.once('data', _exit);
    process.stdin.once('end', _exit);
  } catch (e) { /* 无终端时忽略，交给下方超时退出 */ }
  // 非交互场景（服务 / 计划任务 / 无终端）避免永久挂起：30 秒后自动退出
  setTimeout(_exit, 30000);
}

server.on('error', handleListenError);
wss.on('error', handleListenError);
server.once('listening', printStartupBanner);
tryListen();


// 定时报表 / 自动备份 =======
function taskOutDir(kind) {
  const cfg = kind === 'report' ? (serverConfig.reportTask || {}) : (serverConfig.backupTask || {});
  if (cfg.outDir && String(cfg.outDir).trim()) {
    return path.resolve(DATA_DIR, String(cfg.outDir).trim());
  }
  return path.join(DATA_DIR, kind === 'report' ? 'reports' : 'backups');
}

async function runScheduledTasks() {
  if (runScheduledTasks._busy) return; // 防止重叠运行（邮件发送为异步）
  runScheduledTasks._busy = true;
  try {
    const now = Date.now();
    const r = serverConfig.reportTask || {};
    if (r.enabled && reportTools.shouldRun(r, r.lastRunAt, now)) {
      try {
        const from = r.lastFrom || null;
        const rows = reportTools.gatherTxRows(users, localFlow, from ? { from } : {}); // 定时报表含本地会员流水
        const names = reportTools.writeReport(taskOutDir('report'), rows, {
          clubName: serverConfig.clubName || '',
          timeRange: (from ? reportTools.fmtTime(from) : '启用以来') + ' ~ ' + reportTools.fmtTime(new Date().toISOString()),
          generatedAt: new Date().toISOString(),
        });
        r.lastRunAt = now;
        r.lastFrom = new Date().toISOString();
        console.log('[i] 流水定时报表已生成: ' + taskOutDir('report') + ' (' + names.csv + ')');
        if (r.emailEnabled && r.emailTo && nodemailer) {
          const tos = parseEmailList(r.emailTo); // 多邮箱：统一解析（逗号 / 分号 / 空格），与保存口径一致
          if (tos.length) {
            const clubName = serverConfig.clubName || '智竞俱乐部';
            const csvPath = path.join(taskOutDir('report'), names.csv);
            const htmlPath = path.join(taskOutDir('report'), names.html);
            const r2 = await sendEmail({
              to: tos,
              subject: `【${clubName}】流水报表 ${reportTools.fmtDay(new Date().toISOString())}`,
              text: `附件为 ${reportTools.fmtDay(new Date().toISOString())} 的流水报表（CSV / HTML）。`,
              html: `<div style="font-family:sans-serif;padding:20px;"><h2>${escapeHtml(clubName)} · 流水报表</h2><p>附件为定时生成的流水报表（${escapeHtml(names.csv)} / ${escapeHtml(names.html)}）。</p></div>`,
              attachments: [
                { filename: names.csv, path: csvPath },
                { filename: names.html, path: htmlPath },
              ],
            });
            console.log(r2.ok ? '[i] 报表邮件已发送 → ' + tos.join(',')
              : '[!] 报表邮件发送失败: ' + (r2.error || ''));
          }
        }
      } catch (e) { console.error('[!] 流水报表生成失败:', e.message); }
      saveJSON(CONFIG_FILE, serverConfig);
    }
    // 门店财务报表邮件：逐店独立判断是否到点（店长自助配置的项目，数据范围仅本店）
    let storeMailDirty = false;
    for (const s of stores) {
      const m = storeReportMailOf(s);
      if (!m.enabled || !m.emailTo) continue;
      if (!reportTools.shouldRun(m, m.lastRunAt, now)) continue;
      try {
        const sr = await sendStoreFinanceMail(s, { rangeLabel: '自上次发送至现在' });
        if (s.reportMail) s.reportMail.lastRunAt = new Date().toISOString();
        storeMailDirty = true;
        console.log(sr.ok
          ? `[i] 门店报表邮件已发送「${s.name}」→ ` + sr.tos.join(',')
          : `[!] 门店报表邮件发送失败「${s.name}」: ` + (sr.error || ''));
      } catch (e) { console.error('[!] 门店报表邮件异常「' + s.name + '」:', e.message); }
    }
    if (storeMailDirty) { try { saveJSON(STORES_FILE, stores); } catch (e) {} }
    const b = serverConfig.backupTask || {};
    if (b.enabled && reportTools.shouldRun(b, b.lastRunAt, now)) {
      try {
        const payload = assembleFullBackup();
        const name = reportTools.writeBackup(taskOutDir('backup'), payload);
        b.lastRunAt = now;
        const keep = Math.max(1, parseInt(b.keep, 10) || 20);
        reportTools.listFiles(taskOutDir('backup'), '完整备份_', 1000).slice(keep)
          .forEach(function (f) { try { fs.unlinkSync(path.join(taskOutDir('backup'), f.name)); } catch (e2) {} });
        console.log('[i] 定时自动备份已生成: ' + taskOutDir('backup') + ' (' + name + ')');
      } catch (e) { console.error('[!] 自动备份失败:', e.message); }
      saveJSON(CONFIG_FILE, serverConfig);
    }
    const n = serverConfig.notifyTask || {};
    if (n.enabled && reportTools.shouldRun(n, n.lastRunAt, now)) {
      try {
        const from = n.lastRunAt || (now - 30 * 86400000);
        const clubName = serverConfig.clubName || '智竞俱乐部';
        let sent = 0, fail = 0;
        for (const u of users) {
          if (!u.emailVerified || !u.email) continue;
          if (!u.emailNotify || u.emailNotify.subscribeFreq !== n.freq) continue;
          const html = buildUserDigestHtml(u, from);
          const r3 = await sendEmail({ to: u.email, subject: `【${clubName}】您的${n.freq === 'monthly' ? '月度' : '每周'}账户摘要`, text: '请查看您订阅的账户摘要邮件。', html });
          if (r3.ok) sent++; else fail++;
        }
        n.lastRunAt = now;
        console.log(`[i] 订阅邮件已发送 ${sent} 封${fail ? '，失败 ' + fail + ' 封' : ''}`);
      } catch (e) { console.error('[!] 订阅邮件失败:', e.message); }
      saveJSON(CONFIG_FILE, serverConfig);
    }
  } finally {
    runScheduledTasks._busy = false;
  }
}

// 每 30 秒检查一次任务（错过计划时间后启动时也会补跑一次）
setInterval(runScheduledTasks, 30000);
setTimeout(runScheduledTasks, 3000);
