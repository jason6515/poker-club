/**
 * 实时同步管理器（WebSocket）
 * ------------------------------------------------------------------
 * 与 PC 端共用同一套协议：
 *   连接：ws://host:port/            （管理员需带 ?token=<adminToken> 才有写权限）
 *   上行：{type:'register',role} / {type:'request_state'} /
 *         {type:'data_updated',tournamentId,data} / {type:'state_snapshot',...} /
 *         {type:'tournament_deleted',id} / {type:'members_updated',members}
 *   下行：welcome / state_snapshot / data_updated / tournament_changed /
 *         tournament_deleted / account_updated / config_updated / local_flow_updated
 */
const config = require('../config.js');

const listeners = {};      // { type: [fn, ...] }
let task = null;
let connected = false;
let role = 'mobile';
let token = '';
let state = null;          // 最近一次 state_snapshot（用于页面初次渲染）
let retry = 0;
let retryTimer = null;
let manualClose = false;
// API Key + 多地址容错：主 HOST 连不上时自动轮询备用地址
const hosts = [config.host].concat(config.fallbackHosts || []).filter(Boolean);
let hostIdx = 0;
let everOpened = false;    // 本次生命周期是否已成功连上过（用于决定是否轮询备用地址）

function emit(type, payload) {
  (listeners[type] || []).forEach(fn => { try { fn(payload); } catch (e) {} });
  (listeners['*'] || []).forEach(fn => { try { fn({ type, payload }); } catch (e) {} });
}

function on(type, fn) {
  if (!listeners[type]) listeners[type] = [];
  listeners[type].push(fn);
  return () => off(type, fn);
}
function off(type, fn) {
  if (!listeners[type]) return;
  listeners[type] = listeners[type].filter(f => f !== fn);
}

function connect(opts) {
  const o = opts || {};
  if (o.role) role = o.role;
  if (typeof o.token === 'string') token = o.token;
  manualClose = false;
  if (task && connected) {
    // 已有连接：补发注册与状态请求
    send({ type: 'register', role });
    send({ type: 'request_state' });
    return;
  }
  open();
}

function open() {
  const host = hosts[hostIdx % hosts.length];
  const qs = [];
  if (token) qs.push('token=' + encodeURIComponent(token));
  if (config.apiKey) qs.push('apikey=' + encodeURIComponent(config.apiKey));
  const url = 'ws://' + host + ':' + config.port + '/' + (qs.length ? ('?' + qs.join('&')) : '');
  task = wx.connectSocket({ url });
  task.onOpen(() => {
    connected = true;
    everOpened = true;
    retry = 0;
    emit('open');
    send({ type: 'register', role });
    // 管理员额外注册一次 admin 角色
    if (token) send({ type: 'register', role: 'admin' });
    send({ type: 'request_state' });
  });
  task.onMessage((res) => {
    let msg;
    try { msg = JSON.parse(res.data); } catch (e) { return; }
    if (!msg || !msg.type) return;
    if (msg.type === 'state_snapshot') state = msg;
    emit(msg.type, msg);
  });
  task.onClose(() => { connected = false; emit('close'); scheduleReconnect(); });
  task.onError(() => { connected = false; emit('error'); scheduleReconnect(); });
}

function scheduleReconnect() {
  if (manualClose) return;
  if (retryTimer) return;
  // 从未连上过（连接失败）→ 轮询到下一个备用地址
  if (!everOpened) hostIdx = (hostIdx + 1) % hosts.length;
  retry = Math.min(retry + 1, 6);
  const delay = Math.min(1000 * retry, 8000);
  retryTimer = setTimeout(() => { retryTimer = null; open(); }, delay);
}

function send(msg) {
  // 未连接时直接返回 false：调用方据此走 HTTP 兜底。
  // （曾因「socket 存在就返回 true」造成假成功——界面提示已开始/已暂停，实际没有任何端收到同步）
  if (!task || !connected) return false;
  try {
    task.send({ data: JSON.stringify(msg) });
    return true;
  } catch (e) { return false; }
}

function close() {
  manualClose = true;
  if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
  try { if (task) task.close({}); } catch (e) {}
  task = null; connected = false;
  everOpened = false;
}

// 管理员写操作：推送比赛镜像 / 删除比赛（HTTP 兜底，WS 断开也能同步）
function pushTournament(t) { return send({ type: 'data_updated', tournamentId: t && t.id, data: t }); }
function pushDeleted(id) { return send({ type: 'tournament_deleted', id }); }
function requestState() { return send({ type: 'request_state' }); }

module.exports = {
  connect, close, send, on, off, emit,
  pushTournament, pushDeleted, requestState,
  isConnected: () => connected,
  getState: () => state,
};
