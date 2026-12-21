/**
 * 数据同步模块
 * 支持：
 * 1. BroadcastChannel - 同一浏览器/设备多标签页同步
 * 2. WebSocket - 局域网多设备同步（可选）
 */

const SyncManager = (function() {
  let ws = null;
  let wsReconnectTimer = null;
  let wsConnected = false;
  let listeners = [];
  let reconnectAttempts = 0;
  let currentServerUrl = '';

  // BroadcastChannel - 同设备多标签页同步
  let bc = null;
  try {
    bc = new BroadcastChannel('poker_sync');
    bc.onmessage = (e) => {
      if (e.data && e.data.type) {
        notifyListeners(e.data);
      }
    };
  } catch(e) {
    console.log('BroadcastChannel 不可用，同设备同步将使用 storage 事件');
  }

  // storage 事件 - BroadcastChannel 的后备方案
  window.addEventListener('storage', (e) => {
    if (e.key === 'poker_sync_event') {
      try {
        const data = JSON.parse(e.newValue || '{}');
        if (data.type) {
          notifyListeners(data);
        }
      } catch(err) {}
    }
  });

  // 计算重连延迟（指数退避：5s → 10s → 20s → 30s 封顶）
  function getReconnectDelay() {
    const delay = Math.min(5000 * Math.pow(2, reconnectAttempts), 30000);
    reconnectAttempts++;
    return delay;
  }

  // WebSocket 连接（局域网多设备同步）：localhost 归一为 127.0.0.1（部分系统 localhost 优先解析 IPv6 ::1，服务器只绑 IPv4）
  function normalizeWsUrl(url) {
    if (!url) return url;
    try {
      const u = new URL(url);
      if (u.hostname === 'localhost' || u.hostname === '[::1]') {
        return u.protocol + '//127.0.0.1' + (u.port ? ':' + u.port : '') + u.pathname + u.search + u.hash;
      }
      return url;
    } catch (e) {
      return url.replace('//localhost:', '//127.0.0.1:').replace('//[::1]:', '//127.0.0.1:');
    }
  }
  window.normalizeWsUrl = normalizeWsUrl;

  function connectWS(serverUrl) {
    if (!serverUrl) return;
    serverUrl = normalizeWsUrl(serverUrl);
    currentServerUrl = serverUrl;

    if (ws) {
      ws.close();
      ws = null;
    }

    try {
      // 若本浏览器登录过管理后台，附带管理员 token（服务器据此授予镜像写入权限）
      let wsUrl = serverUrl;
      try {
        const adminToken = localStorage.getItem('poker_admin_token');
        if (adminToken) {
          wsUrl += (wsUrl.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(adminToken);
        }
      } catch(e) {}
      // 公网部署 API Key 鉴权：浏览器 WS 无法自定义请求头，改用查询参数传递
      const _k = (typeof window !== 'undefined') && window.__POKER_API_KEY__;
      if (_k) wsUrl += (wsUrl.includes('?') ? '&' : '?') + 'apikey=' + encodeURIComponent(_k);
      ws = new WebSocket(wsUrl);

      ws.onopen = () => {
        wsConnected = true;
        reconnectAttempts = 0;
        console.log('[Poker] WebSocket 已连接:', serverUrl);
        notifyListeners({ type: 'ws_connected' });
        // 注册为管理端或大屏端
        const role = document.body.getAttribute('data-role') || 'admin';
        ws.send(JSON.stringify({
          type: 'register',
          role
        }));
        // 大屏/选手端在每次连接时主动拉取服务器最新镜像（含已补全的头像），
        // 保证头像等资料即时显示，无需等待下一次管理端广播
        if (role === 'screen' || role === 'player') {
          ws.send(JSON.stringify({ type: 'request_state' }));
        }
      };

      ws.onmessage = (e) => {
        try {
          const data = JSON.parse(e.data);
          if (data.type) {
            notifyListeners(data);
          }
        } catch(err) {}
      };

      ws.onclose = () => {
        wsConnected = false;
        console.log(`[Poker] WebSocket 断开，${Math.round(getReconnectDelay() / 1000)}秒后重连`);
        notifyListeners({ type: 'ws_disconnected' });
        wsReconnectTimer = setTimeout(() => connectWS(currentServerUrl), getReconnectDelay());
      };

      ws.onerror = (e) => {
        wsConnected = false;
        console.error('[Poker] WebSocket 连接失败: ' + (e && e.message ? e.message : '')
          + ' 目标: ' + currentServerUrl
          + '。排查: 1) 服务器是否已启动; 2) 端口是否被占用(占用会自动换端口,以启动窗口实际端口为准);'
          + ' 3) 防火墙是否放行; 4) 地址勿用 localhost, 请用 127.0.0.1 或局域网 IP');
        notifyListeners({ type: 'ws_error' });
      };
    } catch(e) {
      console.log('[Poker] WebSocket 连接失败:', e.message);
    }
  }

  // 断开 WebSocket
  function disconnectWS() {
    if (wsReconnectTimer) {
      clearTimeout(wsReconnectTimer);
      wsReconnectTimer = null;
    }
    if (ws) {
      ws.close();
      ws = null;
    }
    wsConnected = false;
    reconnectAttempts = 0;
  }

  // HTTP 兜底推送：WebSocket 断开时，比赛数据仍通过 HTTP 同步到服务器镜像，
  // 保证选手端 /api/tournaments 始终能看到最新比赛（管理端数据变更时自动调用）
  function httpPushMirror(message) {
    try {
      const isRelevant = message.type === 'data_updated' || message.type === 'state_snapshot' || message.type === 'tournament_deleted';
      if (!isRelevant || !currentServerUrl) return;
      let tournaments = [];
      let deletedIds = [];
      if (message.type === 'data_updated' && message.data && message.data.id) {
        tournaments = [message.data];
      } else if (message.type === 'state_snapshot' && Array.isArray(message.tournaments)) {
        tournaments = message.tournaments;
      } else if (message.type === 'tournament_deleted' && message.id) {
        deletedIds = [message.id];
      }
      const base = currentServerUrl
        .replace(/^wss:\/\//i, 'https://')
        .replace(/^ws:\/\//i, 'http://')
        .replace(/\/+$/, '');
      const headers = { 'Content-Type': 'application/json' };
      try {
        const adminToken = localStorage.getItem('poker_admin_token');
        if (adminToken) headers['x-admin-token'] = adminToken;
      } catch(e) {}
      fetch(base + '/api/admin/mirror', {
        method: 'POST',
        headers,
        body: JSON.stringify({ tournaments, deletedIds }),
      }).catch(() => {});
    } catch (e) { /* 静默降级 */ }
  }

  // 广播消息 (通过 BroadcastChannel + WebSocket，WS 断开时 HTTP 兜底)
  function broadcast(message) {
    // BroadcastChannel（主通道，同一消息只走一个本地通道，避免双通道重复触发）
    let sentViaBC = false;
    if (bc) {
      try { bc.postMessage(message); sentViaBC = true; } catch(e) {}
    }
    // storage 事件后备（仅当 BroadcastChannel 不可用时才降级使用）
    if (!sentViaBC) {
      try {
        localStorage.setItem('poker_sync_event', JSON.stringify({
          ...message,
          _ts: Date.now(),
          _src: 'self' // 标记来源，避免自身重复处理
        }));
      } catch(e) {}
    }

    // WebSocket 发送到服务器；WS 断开或失败时走 HTTP 兜底，保证镜像始终最新
    if (ws && wsConnected) {
      try {
        ws.send(JSON.stringify(message));
      } catch(e) {
        httpPushMirror(message);
      }
    } else {
      httpPushMirror(message);
    }
  }

  // 请求完整状态（重连 / 新设备加入时调用）
  function requestState() {
    broadcast({ type: 'request_state' });
  }

  // 通知监听器
  function notifyListeners(message) {
    for (const cb of listeners) {
      try { cb(message); } catch(e) { console.error(e); }
    }
  }

  // 添加消息监听
  function onMessage(callback) {
    listeners.push(callback);
    return () => {
      listeners = listeners.filter(cb => cb !== callback);
    };
  }

  // 检查 WebSocket 连接状态
  function isWSConnected() {
    return wsConnected;
  }

  return {
    connectWS,
    disconnectWS,
    broadcast,
    requestState,
    onMessage,
    isWSConnected,
  };
})();
