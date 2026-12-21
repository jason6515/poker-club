/**
 * 通用工具：时间/金额格式化、状态与类型文案、段位展示。
 */
const config = require('../config.js');

function pad(n) { return String(n).padStart(2, '0'); }

function fmtDateTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' +
    pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
}

function fmtDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
}

function fmtMoney(n) {
  const v = Number(n) || 0;
  return '¥' + v.toLocaleString('zh-CN');
}

const STATUS_LABELS = { pending: '待开始', running: '进行中', paused: '已暂停', finished: '已结束' };
function statusLabel(s) { return STATUS_LABELS[s] || s || ''; }

function eventTypeLabel(type) { return config.EVENT_TYPE_LABELS[type] || '日赛'; }

function isEntertainment(type) { return !!(type && String(type).indexOf('entertainment') === 0); }

function tierLabel(tier) {
  if (!tier) return '';
  // 兼容两种结构：服务端 computeTier 返回 {tierIcon, tierName}，本地为 {icon, name}
  const icon = tier.tierIcon || tier.icon || '';
  const name = tier.tierName || tier.name || '';
  return (icon + ' ' + name).trim();
}

// 生成头像展示用首字
function initial(nickname) {
  const s = String(nickname || '').trim();
  return s ? s.slice(0, 1) : '?';
}

// 计算一场比赛相对当前的状态补充：报名人数/剩余人数
function tournamentCounts(t) {
  const players = (t && t.players) || [];
  const total = players.length;
  const remaining = players.filter(p => p.status !== 'eliminated' && !p.eliminated).length;
  return { total, remaining };
}

/**
 * 生成「限流重载器」。
 *
 * 背景：比赛进行中（status=running）时，服务端会**约每秒广播一次 data_updated**。
 * 若页面每收到一条就重新发 HTTP 拉全量列表再重建 setData，就会变成
 * 「每秒一次网络请求 + 一次整表渲染」——小程序会肉眼可见地卡，
 * 严重时事件队列被排满，表现成「点哪儿都没反应」。
 *
 * 用法：
 *   this._reloadSoon = makeReloader(() => { if (this._visible) this.loadTournaments(); }, 4000);
 *   sync.on('data_updated', () => this._reloadSoon());
 */
function makeReloader(fn, wait) {
  var timer = null;
  var last = 0;
  var gap = wait || 3000;
  function run() { timer = null; last = Date.now(); fn(); }
  return function throttled() {
    var rest = gap - (Date.now() - last);
    if (rest <= 0) {
      if (timer) { clearTimeout(timer); }
      run();
    } else if (!timer) {
      timer = setTimeout(run, rest);
    }
  };
}

// 报名条件：只列实际需要的票种，不写「并扣」「免门票」等多余解释
// 报名门票数：显式 0 = 免费；缺字段（老数据）仍按 1 张
function entryTicketCount(t) {
  const raw = t && t.entryTickets;
  if (raw === undefined || raw === null || raw === '') return 1;
  return Math.max(0, parseInt(raw, 10) || 0);
}

// 报名门票是否命中免票白名单（服务端在 user.whitelistFreeTypes 下发生效类型）。
// 冠军赛/月赛/邀请赛需要冠军卡/月票/邀请函，白名单不能豁免。
function entryTicketWaived(t, user) {
  const types = (user && Array.isArray(user.whitelistFreeTypes)) ? user.whitelistFreeTypes : [];
  if (!t || ['monthly', 'champion', 'invitational'].indexOf(t.type) >= 0) return false;
  const tt = String(t.type || '');
  return types.some(x => (x === 'entertainment' ? tt.indexOf('entertainment') === 0 : x === tt));
}

// 每个需要的票种单独一格：月票/冠军卡/邀请函为硬门槛，门票按需（可为 0 不显示）
function entryBoxes(t) {
  const n = entryTicketCount(t);
  const type = (t && t.type) || '';
  const boxes = [];
  if (type === 'monthly') boxes.push({ name: '月票', num: '1' });
  else if (type === 'champion') boxes.push({ name: '冠军卡', num: '1' });
  else if (type === 'invitational') boxes.push({ name: '邀请函', num: '1' });
  if (n > 0) boxes.push({ name: '门票', num: String(n) });
  if (!boxes.length) boxes.push({ name: '免费', num: '报名' });
  return boxes;
}

function entryCond(t) {
  const boxes = entryBoxes(t);
  const full = boxes.map(b => b.name + ' ' + b.num + (b.name === '免费' ? '' : ' 张')).join(' + ');
  const first = boxes[0];
  return {
    boxes,
    full,
    short: boxes.length === 1 ? first.name : boxes.map(b => b.name + b.num).join('+'),
    sub: first.name === '免费' ? '报名' : (boxes.length === 1 ? first.num + ' 张' : '共 ' + boxes.length + ' 种'),
  };
}

module.exports = {
  fmtDateTime, fmtDate, fmtMoney, statusLabel, eventTypeLabel,
  isEntertainment, tierLabel, initial, tournamentCounts, makeReloader, entryCond, entryTicketCount, entryBoxes, entryTicketWaived,
};
