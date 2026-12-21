/**
 * 选手端逻辑
 * 功能：注册 / 登录 / 扫码登录 / 自助报名 / 退赛 / Rebuy / Addon / 我的信息与流水
 * 数据源：综合服务器 REST API（同源访问）
 */

const PlayerApp = (function() {
  const TOKEN_KEY = 'poker_user_token';
  let token = localStorage.getItem(TOKEN_KEY) || '';
  let user = null;
  let tournaments = [];
  // 域名根路径进入后的默认落地页：用户中心（「我的」）。
  // 需求：域名访问 → 未登录进登录页 / 已登录进用户中心；要看去赛事页点底部「赛事」即可。
  let currentTab = 'mine';
  let pendingLoginId = null; // 扫码直达时待确认的 loginId
  let qrPollTimer = null;
  let refreshTimer = null;

  // 赛事类型中文标签（选手端赛事卡片/详情使用）
  const EVENT_TYPE_LABELS = {
    daily: '日赛',
    weekly: '周赛',
    monthly: '月赛',
    master: '🎖 大师赛',
    champion: '🏆 冠军赛',
    invitational: '📩 邀请赛',
    // ① 滚存边池
    entertainment_mushroom: '娱乐赛 · 蘑菇游戏',
    entertainment_hotpot: '娱乐赛 · 火锅游戏',
    entertainment_highhand: '娱乐赛 · 高手牌池',
    entertainment_fishpool: '娱乐赛 · 鱼塘池',
    // ② 直付惩罚
    entertainment_squid: '娱乐赛 · 鱿鱼标记',
    entertainment_squidpool: '娱乐赛 · 鱿鱼池',
    entertainment_standup: '娱乐赛 · 起立游戏',
    entertainment_hell: '娱乐赛 · 地狱游戏',
    entertainment_rollercoaster: '娱乐赛 · 过山车',
    // ③ 奖励触发
    entertainment_firetruck: '娱乐赛 · 消防车',
    entertainment_72: '娱乐赛 · 7-2 游戏',
    entertainment_bombbonus: '娱乐赛 · 炸弹奖励',
    entertainment_bounty: '娱乐赛 · 赏金猎人',
    // ④ 手牌变种
    entertainment_bombpot: '娱乐赛 · 炸弹池',
    entertainment_ocean: '娱乐赛 · 海洋游戏',
    // ⑤ 冷门少见
    entertainment_bubble: '娱乐赛 · 泡泡局',
    entertainment_trafficlight: '娱乐赛 · 红绿灯',
    entertainment_monopoly: '娱乐赛 · 大富翁',
  };

  // 基础工具 =======

  function toast(msg, type) {
    // 表现为「点了按钮毫无反应」，是本次「发送验证码没反应」的隐蔽成因之一。
    let box = document.getElementById('toast-container');
    if (!box) {
      box = document.createElement('div');
      box.id = 'toast-container';
      document.body.appendChild(box);
    }
    const el = document.createElement('div');
    el.className = 'toast' + (type === 'success' ? ' toast-success' : type === 'error' ? ' toast-error' : type === 'warning' ? ' toast-warning' : '');
    el.textContent = msg;
    box.appendChild(el);
    setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity 0.3s'; }, 2200);
    setTimeout(() => el.remove(), 2600);
  }

  // toast 2 秒即消失，用户常误判为「没反应」，故结果同时常驻在验证码行下方。
  function setCodeHint(id, msg, type) {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = msg || '';
    el.className = 'code-hint' + (type === 'success' ? ' ok' : type === 'error' ? ' err' : '');
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  // 属性值转义（用于 value="..." / data-*="..." 等）：与 admin.js 同实现
  function escapeAttr(str) {
    if (!str) return '';
    return String(str).replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function formatLevelDurations(t) {
    if (!t) return '';
    if (t.levelDurations && typeof t.levelDurations === 'object') {
      const s = t.levelDurations.lateLevelStart || 11;
      const e = Math.round((t.levelDurations.earlyDuration || 1200) / 60);
      const l = Math.round((t.levelDurations.lateDuration || 1200) / 60);
      if (e === l) return `每级 ${e} 分钟`;
      return `Level 1-${s - 1} 为 ${e} 分钟 · Level ${s} 起为 ${l} 分钟`;
    }
    return `每级 ${Math.round((t.levelDuration || 1200) / 60)} 分钟`;
  }

  // 统一流水时间格式化（本地时区，固定 yyyy-MM-dd HH:mm:ss）。
  // 与后台 fmtDateTime 同源，确保选手端「我的」流水时间与后台屏显/CSV 导出完全一致（同本地时区、同格式）。
  function fmtDateTime(iso) {
    const d = iso ? new Date(iso) : null;
    if (!d || isNaN(d.getTime())) return '';
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }

  // 通用 API 请求
  async function api(path, options) {
    const opts = options || {};
    const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
    // 公网部署 API Key 鉴权：window.__POKER_API_KEY__ 由服务器注入到页面
    const _k = (typeof window !== 'undefined') && window.__POKER_API_KEY__;
    if (_k) headers['X-API-Key'] = _k;
    const res = await fetch(path, {
      ...opts,
      headers,
    });
    let data = {};
    try { data = await res.json(); } catch (e) {}
    if (!res.ok) {
      const err = new Error(data.error || '请求失败，请检查网络');
      err.status = res.status;
      throw err;
    }
    return data;
  }

  // 弹窗（手机端渲染为底部抽屉，桌面端为居中对话框；结构对齐 admin.css 的 .modal）
  function showModal(title, body, footer) {
    const container = document.getElementById('modalContainer');
    container.innerHTML = `
      <div class="modal-overlay" onclick="if(event.target===this)PlayerApp.closeModal()">
        <div class="modal">
          <div class="modal-grab" aria-hidden="true"></div>
          <div class="modal-header">
            <h2>${escapeHtml(title)}</h2>
            <button class="modal-close" onclick="PlayerApp.closeModal()">&times;</button>
          </div>
          <div class="modal-body">${body}</div>
          ${footer ? `<div class="modal-footer">${footer}</div>` : ''}
        </div>
      </div>`;
  }

  // 统一加载态：品牌化骨架屏（列表/整页用），替代「⏳ 加载中...」文字块
  function loadingHtml(text) {
    return `<div class="p-loading-skeleton">
        <div class="sk-bar sk-head"></div>
        <div class="sk-card"><div class="sk-line w60"></div><div class="sk-line w90"></div><div class="sk-line w40"></div></div>
        <div class="sk-card"><div class="sk-line w50"></div><div class="sk-line w80"></div></div>
        <div class="p-loading-text">${escapeHtml(text || '正在加载')}</div>
      </div>`;
  }
  // 弹窗内的加载态（更紧凑，避免弹窗被骨架屏撑高）
  function loadingInlineHtml(text) {
    return `<div style="text-align:center;padding:22px 8px;color:var(--color-text-dim);font-size:13px;">
        <span class="pp-spinner"></span>
        <div style="margin-top:10px;letter-spacing:.1em;">${escapeHtml(text || '正在加载')}</div>
      </div>`;
  }

  // 弹窗（title 允许 HTML，调用方自行确保可信）
  function showModalHtmlTitle(titleHtml, body, footer) {
    const container = document.getElementById('modalContainer');
    container.innerHTML = `
      <div class="modal-overlay" onclick="if(event.target===this)PlayerApp.closeModal()">
        <div class="modal">
          <div class="modal-grab" aria-hidden="true"></div>
          <div class="modal-header">
            <h2>${titleHtml}</h2>
            <button class="modal-close" onclick="PlayerApp.closeModal()">&times;</button>
          </div>
          <div class="modal-body">${body}</div>
          ${footer ? `<div class="modal-footer">${footer}</div>` : ''}
        </div>
      </div>`;
  }

  function closeModal() {
    document.getElementById('modalContainer').innerHTML = '';
  }

  // 视图切换 =======

  function showView(name) {
    document.querySelectorAll('.view').forEach(el => el.classList.add('hidden'));
    const target = document.getElementById('view-' + name);
    if (target) target.classList.remove('hidden');
    document.getElementById('tabbar').classList.toggle('hidden', name !== 'app');
    // 认证页（登录/注册/找回/扫码）隐藏顶部栏：让登录页成为完整的首屏，品牌区不与环境栏重复
    document.body.classList.toggle('auth-mode', name !== 'app');
    applyChannelAvailability();
    if (name === 'qrlogin') startQRLogin();
  }

  // ─── URL 路由（独立页面结构：/user/* 认证页、/<账号>/{game,shows,historys,mine,rank,profile} 各独立页）───
  const TAB_PATH = { events: 'game', history: 'historys', ranking: 'rank', mine: 'mine', showcase: 'showcase' };
  const PATH_TAB = { game: 'events', shows: 'events', historys: 'history', history: 'history', rank: 'ranking', ranking: 'ranking', mine: 'mine', profile: 'mine', showcase: 'showcase' };

  // 当前登录用户的 URL 账号段（账号名优先，缺省用 username；编码以适配特殊字符）
  function accountSeg() {
    if (!user) return '';
    return encodeURIComponent(String(user.account || user.username || '').trim());
  }

  // 解析当前/指定路径到路由描述
  function parseRoutePath(pathname) {
    const pn = pathname || location.pathname;
    let m = /^\/user\/(login|register|forgot|qrlogin)\/?$/.exec(pn);
    if (m) return { kind: 'auth', auth: m[1] };
    m = /^\/([^/]+)\/(game|shows|showcase|historys|history|rank|ranking|mine|profile)\/?$/.exec(pn);
    if (m) return { kind: 'account', account: m[1], tab: PATH_TAB[m[2]] || 'events' };
    if (pn === '/' || pn === '') return { kind: 'root' };
    return { kind: 'unknown' };
  }

  // 切换 tab 并同步 URL（pushState：可被浏览器前进/后退导航）
  function navToApp(tab) {
    if (tab) currentTab = tab;
    const seg = accountSeg();
    if (seg) history.pushState({ tab: currentTab }, '', '/' + seg + '/' + (TAB_PATH[currentTab] || 'game'));
    switchTab(currentTab);
  }

  function enterApp(tab, replace) {
    if (tab) currentTab = tab;
    showView('app');
    const seg = accountSeg();
    if (seg) {
      const path = '/' + seg + '/' + (TAB_PATH[currentTab] || 'game');
      if (replace) history.replaceState({ tab: currentTab }, '', path);
      else history.pushState({ tab: currentTab }, '', path);
    }
    switchTab(currentTab);
    loadClubName(); // 拉取服务器俱乐部名称并刷新顶部
    connectWS(); // 实时同步：管理端创建/修改比赛立即刷新
    // 每 30 秒自动刷新赛事数据（兜底）
    if (refreshTimer) clearInterval(refreshTimer);
    refreshTimer = setInterval(() => {
      if (document.getElementById('view-app') && !document.getElementById('view-app').classList.contains('hidden') && currentTab === 'events') {
        loadEvents(true);
      }
    }, 30000);
  }

  // 登录/注册成功后应落地的 tab（支持 ?next= 回跳账号域页面）
  function resolveNextTab() {
    try {
      const params = new URLSearchParams(location.search);
      const next = params.get('next');
      if (next) {
        const r = parseRoutePath(next);
        if (r.kind === 'account') return r.tab;
      }
    } catch (e) { /* ignore */ }
    return 'events';
  }

  // 需要登录的页面：未登录一律落到独立登录页 URL
  //  · 账号域页 /<账号>/<tab>：带 ?next= 记住目标页，登录后回跳
  //  · 域名根路径（/）与未知路径：规范到 /user/login（刷新 / 分享 / 后退都稳定，不再停在 /）
  function routeToLoginIfNeeded(route) {
    if (route.kind === 'account') {
      const next = location.pathname;
      history.replaceState(null, '', '/user/login?next=' + encodeURIComponent(next));
    } else if (route.kind === 'root' || route.kind === 'unknown') {
      history.replaceState(null, '', '/user/login');
    }
    showView('login');
  }

  // 浏览器前进/后退：同步到对应 tab 或登录页
  function onPopState() {
    const route = parseRoutePath();
    if (route.kind === 'account' && user) {
      switchTab(route.tab);
    } else if (route.kind === 'auth') {
      if (route.auth === 'register') showView('register');
      else if (route.auth === 'qrlogin') showView('qrlogin');
      else if (route.auth === 'forgot') showView('forgot');
      else showView('login');
    } else if (user) {
      if (document.getElementById('view-app').classList.contains('hidden')) enterApp(currentTab, true);
      else switchTab(currentTab);
    } else {
      showView('login');
    }
  }

  // 认证页之间切换并同步 URL（/user/login|register|forgot|qrlogin）
  function goAuth(name) {
    const seg = (name === 'register' || name === 'forgot' || name === 'qrlogin') ? name : 'login';
    if (user && seg !== 'login') {
      enterApp('events', true); // 已登录再点注册/找回等 → 直接进用户中心
      return;
    }
    history.pushState({}, '', '/user/' + seg);
    showView(seg);
  }

  // WebSocket 实时同步（与服务器同源，收到广播立即刷新）
  let ws = null;
  function connectWS() {
    try {
      if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
      const proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
      // localhost → 127.0.0.1：规避 IPv6 ::1 解析失败导致连不上服务器
      let host = location.host || '127.0.0.1:9090';
      if (typeof window.normalizeWsUrl === 'function') {
        host = window.normalizeWsUrl(proto + host).replace(/^ws(s?):\/\//, '');
      } else if (host.startsWith('localhost:')) {
        host = '127.0.0.1:' + host.slice(10);
      }
      // 公网部署 API Key 鉴权：浏览器 WS 无法自定义请求头，改用查询参数传递
      let wsUrl = proto + host;
      const _k = (typeof window !== 'undefined') && window.__POKER_API_KEY__;
      if (_k) wsUrl += (wsUrl.indexOf('?') >= 0 ? '&' : '?') + 'apikey=' + encodeURIComponent(_k);
      ws = new WebSocket(wsUrl);
      ws.onopen = () => {
        ws.send(JSON.stringify({ type: 'register', role: 'player' }));
      };
      ws.onmessage = (e) => {
        try {
          const msg = JSON.parse(e.data);
          if (!msg.type) return;
          // 比赛数据变化 → 立即刷新赛事列表（含报名后状态、桌位）
          if (msg.type === 'data_updated' || msg.type === 'state_snapshot' || msg.type === 'tournament_changed' || msg.type === 'tournament_deleted') {
            if (document.getElementById('view-app') && !document.getElementById('view-app').classList.contains('hidden')) {
              if (currentTab === 'events') loadEvents(true);
              else if (currentTab === 'mine') renderMine();
              else if (currentTab === 'ranking') renderRanking();
              else if (currentTab === 'history') renderHistory();
            }
          }
          // 账号数据变化（充值/发门票/报名扣费）→ 刷新个人中心
          if (msg.type === 'account_updated') {
            if (currentTab === 'mine') renderMine();
            else if (currentTab === 'ranking') renderRanking();
            else if (currentTab === 'history') renderHistory();
          }
          // 管理端修改系统配置（门票价格/俱乐部名）→ 立即刷新个人中心与兑换弹窗
          if (msg.type === 'config_updated') {
            if (msg.config && msg.config.ticketPrice) cachedTicketPrice = msg.config.ticketPrice;
            if (msg.config && msg.config.clubName) {
              cachedClubName = msg.config.clubName;
              applyClubName(msg.config.clubName);
            }
            if (msg.config) applyBranding(msg.config);
            if (currentTab === 'mine') renderMine();
            refreshOpenExchangeModal(msg.config);
          }
        } catch (err) { /* 忽略非 JSON 消息 */ }
      };
      ws.onclose = () => {
        // 5 秒后重连（网络抖动自动恢复）
        setTimeout(() => { ws = null; connectWS(); }, 5000);
      };
      ws.onerror = () => { try { ws.close(); } catch (e) {} };
    } catch (e) { /* WebSocket 不可用时降级为轮询 */ }
  }

  function switchTab(tab) {
    // 风采栏目被关闭时不允许进入（直接兜底回赛事页）
    if (tab === 'showcase' && !cachedShowcaseEnabled) tab = 'events';
    currentTab = tab;
    document.querySelectorAll('#tabbar .tab').forEach(el => {
      el.classList.toggle('active', el.dataset.tab === tab);
    });
    if (tab === 'events') loadEvents();
    else if (tab === 'ranking') renderRanking();
    else if (tab === 'history') renderHistory();
    else if (tab === 'showcase') renderShowcase();
    else renderMine();
  }

  // 认证 =======

  async function doLogin() {
    const account = document.getElementById('login_account').value.trim();
    const password = document.getElementById('login_password').value;
    if (!account || !password) return toast('请输入账号和密码', 'error');
    try {
      const data = await api('/api/login', { method: 'POST', body: JSON.stringify({ account, password }) });
      token = data.token;
      user = data.user;
      localStorage.setItem(TOKEN_KEY, token);
      await confirmPendingQR(); // 扫码直达场景：登录成功后确认
      toast('登录成功', 'success');
      enterApp(resolveNextTab(), true);
      maybeShowNotice();
    } catch (e) {
      toast(e.message, 'error');
    }
  }

  async function doRegister() {
    const nickname = document.getElementById('reg_nickname').value.trim();
    const username = document.getElementById('reg_username').value.trim();
    const phone = document.getElementById('reg_phone').value.trim();
    const phoneCode = ((document.getElementById('reg_phonecode') || {}).value || '').trim();
    const email = document.getElementById('reg_email').value.trim();
    const code = document.getElementById('reg_code').value.trim();
    const password = document.getElementById('reg_password').value;
    const password2 = document.getElementById('reg_password2').value;
    const agreeEl = document.getElementById('reg_agree');
    if (!nickname) return toast('请输入昵称', 'error');
    // 账号名选填：填了才校验格式；留空由服务端生成默认账号名（登录后可改一次）
    if (username && !/^[A-Za-z0-9_.\-!#$%^&*+=]{3,20}$/.test(username)) return toast('账号名需 3-20 位字母/数字/符号（不含中文）', 'error');
    if (!/^1\d{10}$/.test(phone)) return toast('请输入正确的 11 位手机号', 'error');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return toast('请输入正确的邮箱地址', 'error');
    // 渠道就绪时才强制验证码（与未配置 SMTP/短信服务时的放宽策略一致）
    if (authCfg.smsReady && !phoneCode) { setCodeHint('reg_phone_hint', '请输入手机验证码', 'error'); return toast('请输入手机验证码', 'error'); }
    if (authCfg.emailReady && !code) { setCodeHint('reg_hint', '请输入邮箱验证码', 'error'); return toast('请输入邮箱验证码', 'error'); }
    if (password.length < 6) return toast('密码至少 6 位', 'error');
    if (password !== password2) return toast('两次输入的密码不一致', 'error');
    if (agreeEl && !agreeEl.checked) return toast('请先阅读并同意《用户服务协议》和《隐私政策》', 'error');
    try {
      const data = await api('/api/register', {
        method: 'POST',
        body: JSON.stringify({ nickname, username, phone, phoneCode, email, code, password }),
      });
      token = data.token;
      user = data.user;
      localStorage.setItem(TOKEN_KEY, token);
      await confirmPendingQR();
      toast('注册成功，欢迎加入！', 'success');
      enterApp(resolveNextTab(), true);
      maybeShowNotice();
    } catch (e) {
      toast(e.message, 'error');
    }
  }


  // 关键点：结果同时写入验证码行下方的内联常驻提示（成功绿 / 失败红），
  // 并给出按钮中间态与失败复原——避免用户因只看到 2 秒即逝的 toast 而误判「点了没反应」。
  async function sendCodeFlow(o) {
    const email = String(o.email || '').trim();
    setCodeHint(o.hintId, '', '');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      const m = '请输入正确的邮箱地址';
      setCodeHint(o.hintId, m, 'error'); toast(m, 'error'); return;
    }
    const btn = document.getElementById(o.btnId);
    if (btn) { btn.disabled = true; btn.textContent = '发送中…'; }
    try {
      await api('/api/email/send-code', { method: 'POST', body: JSON.stringify({ email, purpose: o.purpose }) });
      const m = o.okText || ('验证码已发送到 ' + email + '，请查收（10 分钟内有效）');
      setCodeHint(o.hintId, m, 'success');
      toast('验证码已发送到邮箱，请查收', 'success');
      startCodeCountdown(o.btnId);
    } catch (e) {
      const m = (e && e.message) ? e.message : '验证码发送失败，请稍后重试';
      setCodeHint(o.hintId, m, 'error');
      toast(m, 'error');
      if (btn) { btn.disabled = false; btn.textContent = '获取验证码'; }
    }
  }

  async function sendLoginEmailCode() {
    await sendCodeFlow({
      email: (document.getElementById('le_email') || {}).value,
      purpose: 'login', btnId: 'le_sendcode', hintId: 'le_hint',
    });
  }

  async function doLoginEmailCode() {
    const email = document.getElementById('le_email').value.trim();
    const code = document.getElementById('le_code').value.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return toast('请输入正确的邮箱地址', 'error');
    if (!code) return toast('请输入邮箱验证码', 'error');
    try {
      const data = await api('/api/login-email-code', { method: 'POST', body: JSON.stringify({ email, code }) });
      token = data.token;
      user = data.user;
      localStorage.setItem(TOKEN_KEY, token);
      await confirmPendingQR();
      toast('登录成功', 'success');
      enterApp(resolveNextTab(), true);
      maybeShowNotice();
    } catch (e) { toast(e.message, 'error'); }
  }

  // ========== 邮箱：绑定 / 更换 / 解绑 ==========（更换需两步验证：身份验证可用当前邮箱或已绑定手机号二选一，再验新邮箱，服务端强制）
  let emailChangeTicket = null;
  let emailIdentityVia = 'email'; // 身份验证渠道（email | phone），用于第二步提示

  // —— 首次绑定（当前无邮箱）：单步完成 ——
  async function sendBindEmailCode() {
    const email = ((document.getElementById('be_email') || {}).value || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { setCodeHint('be_hint', '请输入正确的邮箱地址', 'error'); return toast('请输入正确的邮箱地址', 'error'); }
    try {
      await api('/api/email/send-code', { method: 'POST', body: JSON.stringify({ token, email, purpose: 'bind' }) });
      setCodeHint('be_hint', '验证码已发送到 ' + email + '，请查收', 'success');
      toast('验证码已发送到邮箱，请查收', 'success');
      startCodeCountdown('be_sendcode');
    } catch (e) { setCodeHint('be_hint', e.message, 'error'); toast(e.message, 'error'); }
  }

  async function doBindEmail() {
    const email = ((document.getElementById('be_email') || {}).value || '').trim();
    const code = ((document.getElementById('be_code') || {}).value || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { setCodeHint('be_hint', '请输入正确的邮箱地址', 'error'); return toast('请输入正确的邮箱地址', 'error'); }
    if (!code) { setCodeHint('be_hint', '请输入邮箱验证码', 'error'); return toast('请输入邮箱验证码', 'error'); }
    try {
      const data = await api('/api/me/bind-email', { method: 'POST', body: JSON.stringify({ token, email, code }) });
      user = data.user;
      closeModal();
      toast('邮箱绑定成功！', 'success');
      switchTab('mine');
    } catch (e) { setCodeHint('be_hint', e.message, 'error'); toast(e.message, 'error'); }
  }

  // —— 第一步：验证身份（当前邮箱 或 已绑定手机号，二选一，与更换手机号对齐）——
  async function sendCurrentEmailCode() {
    if (!user || !user.email) return toast('当前未绑定邮箱', 'warning');
    try {
      await api('/api/email/send-code', { method: 'POST', body: JSON.stringify({ token, email: user.email, purpose: 'bind-old' }) });
      toast('身份验证码已发送到当前邮箱「' + user.email + '」，请查收', 'success');
      startCodeCountdown('be_sendcode');
    } catch (e) { toast(e.message, 'error'); }
  }

  // 验证方式胶囊：切换选中态（更换手机号 / 更换邮箱共用，交互与小程序一致）
  function markViaChip(boxId, via) {
    const box = document.getElementById(boxId);
    if (!box) return;
    Array.prototype.forEach.call(box.querySelectorAll('.via-chip'), (el) => {
      el.classList.toggle('on', el.getAttribute('data-via') === via);
    });
  }

  // 身份验证方式切换（email | phone）：点胶囊即切，同步提示与验证码框占位文案
  function setEmailVia(via) {
    const v = via === 'phone' ? 'phone' : 'email';
    const u = user || {};
    if (v === 'phone' && !u.phone) return toast('当前未绑定手机号', 'warning');
    if (v === 'email' && !u.email) return toast('当前未绑定邮箱', 'warning');
    emailIdentityVia = v;
    markViaChip('be_via_box', v);
    const tip = document.getElementById('be_via_tip');
    if (tip) tip.textContent = v === 'phone'
      ? '验证码将发送到已绑定手机号 ' + (u.phone || '')
      : '验证码将发送到当前邮箱 ' + (u.email || '');
    const code = document.getElementById('be_idcode');
    if (code) code.placeholder = v === 'phone' ? '手机收到的验证码' : '当前邮箱收到的验证码';
  }

  async function sendEmailIdentityCode() {
    const via = emailIdentityVia === 'phone' ? 'phone' : 'email';
    const u = user || {};
    try {
      if (via === 'phone') {
        await api('/api/phone/send-code', { method: 'POST', body: JSON.stringify({ token, phone: u.phone, purpose: 'verify-for-email' }) });
        setCodeHint('be_hint', '验证码已发送到手机 ' + (u.phone || '') + '，请查收', 'success');
        toast('验证码已发送到手机，请查收', 'success');
      } else {
        await api('/api/email/send-code', { method: 'POST', body: JSON.stringify({ token, email: u.email, purpose: 'bind-old' }) });
        setCodeHint('be_hint', '验证码已发送到当前邮箱 ' + (u.email || '') + '，请查收', 'success');
        toast('验证码已发送到邮箱，请查收', 'success');
      }
      const el = document.getElementById('be_idcode');
      const btn = el && el.parentElement ? el.parentElement.querySelector('button') : null;
      if (btn) startCodeCountdownBtn(btn);
    } catch (e) { setCodeHint('be_hint', e.message, 'error'); toast(e.message, 'error'); }
  }

  async function verifyCurrentEmail() {
    const via = emailIdentityVia === 'phone' ? 'phone' : 'email';
    const code = ((document.getElementById('be_idcode') || {}).value || '').trim();
    if (!code) return toast(via === 'phone' ? '请输入手机收到的验证码' : '请输入当前邮箱收到的验证码', 'error');
    try {
      // 统一走通用换绑身份验证：target=email，via 可为 email（当前邮箱）或 phone（已绑定手机号）
      const data = await api('/api/me/verify-identity', { method: 'POST', body: JSON.stringify({ token, target: 'email', via, code }) });
      emailChangeTicket = data.changeTicket;
      emailIdentityVia = via;
      toast('身份验证通过，请填写新邮箱', 'success');
      renderEmailChangeStep2();
    } catch (e) { setCodeHint('be_hint', e.message, 'error'); toast(e.message, 'error'); }
  }

  // —— 第二步：验证新邮箱归属并完成更换 ——
  function renderEmailChangeStep2() {
    showModal('更换邮箱（2/2）· 填写新邮箱', `
      <p class="modal-tip">身份已验证 <span style="color:var(--color-green);">✓</span>（用${emailIdentityVia === 'phone' ? '已绑定手机号' : '当前邮箱'}验证）　当前邮箱：<b style="color:var(--color-text);">${escapeHtml(user.email)}</b></p>
      <label class="form-label">新邮箱</label>
      <input class="input" id="be_newemail" type="email" placeholder="输入新的邮箱地址" autocomplete="email">
      <label class="form-label" style="margin-top:8px;">新邮箱收到的验证码</label>
      <div class="code-row">
        <input class="input" id="be_newcode" placeholder="新邮箱收到的验证码" maxlength="6" autocomplete="one-time-code">
        <button class="btn btn-outline btn-code" type="button" id="be_sendcode" onclick="PlayerApp.sendNewEmailCode()">获取验证码</button>
      </div>
      <div class="code-hint" id="be_hint"></div>
      <p class="modal-tip" style="margin-top:10px;">更换成功后，原邮箱会收到一封变更提醒邮件。</p>
      <button class="btn btn-warning" style="margin-top:8px;" onclick="PlayerApp.doUnbindEmail()">解绑当前邮箱</button>
    `, `
      <button class="btn" onclick="PlayerApp.closeModal()">取消</button>
      <button class="btn btn-primary btn-block" onclick="PlayerApp.doChangeEmail()">确认更换</button>
    `);
  }

  async function sendNewEmailCode() {
    const email = ((document.getElementById('be_newemail') || {}).value || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { setCodeHint('be_hint', '请输入正确的新邮箱地址', 'error'); return toast('请输入正确的新邮箱地址', 'error'); }
    if (user && user.email && email.toLowerCase() === String(user.email).toLowerCase()) { setCodeHint('be_hint', '新邮箱与当前邮箱相同，无需更换', 'error'); return toast('新邮箱与当前邮箱相同，无需更换', 'warning'); }
    try {
      await api('/api/email/send-code', { method: 'POST', body: JSON.stringify({ token, email, purpose: 'bind' }) });
      setCodeHint('be_hint', '验证码已发送到 ' + email + '，请查收', 'success');
      toast('验证码已发送到「' + email + '」，请查收', 'success');
      startCodeCountdown('be_sendcode');
    } catch (e) { setCodeHint('be_hint', e.message, 'error'); toast(e.message, 'error'); }
  }

  async function doChangeEmail() {
    const email = ((document.getElementById('be_newemail') || {}).value || '').trim();
    const code = ((document.getElementById('be_newcode') || {}).value || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { setCodeHint('be_hint', '请输入正确的新邮箱地址', 'error'); return toast('请输入正确的新邮箱地址', 'error'); }
    if (!code) { setCodeHint('be_hint', '请输入新邮箱收到的验证码', 'error'); return toast('请输入新邮箱收到的验证码', 'error'); }
    if (!emailChangeTicket) { setCodeHint('be_hint', '身份验证已失效，请重新验证当前邮箱', 'error'); return toast('身份验证已失效，请重新验证当前邮箱', 'error'); }
    try {
      const data = await api('/api/me/bind-email', { method: 'POST', body: JSON.stringify({ token, email, code, changeTicket: emailChangeTicket }) });
      user = data.user;
      emailChangeTicket = null;
      closeModal();
      toast('邮箱更换成功！', 'success');
      switchTab('mine');
    } catch (e) { setCodeHint('be_hint', e.message, 'error'); toast(e.message, 'error'); }
  }

  function showBindEmailModal() {
    if (!user) return toast('请先登录', 'error');
    emailChangeTicket = null;
    // 尚未绑定：单步完成绑定
    if (!user.email) {
      showModal('绑定邮箱', `
        <p class="modal-tip">用于邮箱验证码登录、找回密码、余额消费通知、订阅周/月报摘要。当前尚未绑定邮箱。</p>
        <label class="form-label">邮箱</label>
        <input class="input" id="be_email" type="email" placeholder="example@qq.com" autocomplete="email">
        <label class="form-label" style="margin-top:8px;">邮箱验证码</label>
        <div class="code-row">
          <input class="input" id="be_code" placeholder="邮箱验证码（必填）" maxlength="6" autocomplete="one-time-code">
          <button class="btn btn-outline btn-code" type="button" id="be_sendcode" onclick="PlayerApp.sendBindEmailCode()">获取验证码</button>
        </div>
        <div class="code-hint" id="be_hint"></div>
      `, `
        <button class="btn" onclick="PlayerApp.closeModal()">取消</button>
        <button class="btn btn-primary" onclick="PlayerApp.doBindEmail()">确认绑定</button>
      `);
      return;
    }
    // 已绑定：第一步先验证身份（当前邮箱 或 已绑定手机号，二选一，与更换手机号流程完全一致）
    const viaPhone = !!user.phone;
    emailIdentityVia = 'email';
    showModal('更换邮箱（1/2）· 身份验证', `
      <p class="modal-tip">为保护账号安全，更换邮箱需先验证身份（可用<b>当前邮箱</b>或<b>已绑定手机号</b>），通过后再填写新邮箱。</p>
      <div class="field-tip" style="margin:0 0 10px;">当前绑定：<b style="color:var(--color-text);">${escapeHtml(user.email)}</b> ${user.emailVerified ? '<span style="color:var(--color-green);">✓已验证</span>' : '<span style="color:var(--color-orange);">未验证</span>'}</div>
      <label class="form-label">验证方式</label>
      <div class="via-chips" id="be_via_box">
        <div class="via-chip on" data-via="email" onclick="PlayerApp.setEmailVia('email')">当前邮箱</div>
        ${viaPhone ? `<div class="via-chip" data-via="phone" onclick="PlayerApp.setEmailVia('phone')">已绑定手机号</div>` : ''}
      </div>
      <div id="be_via_tip" class="field-tip">验证码将发送到当前邮箱 ${escapeHtml(user.email)}</div>
      <div class="code-row" style="margin-top:8px;">
        <input class="input" id="be_idcode" placeholder="当前邮箱收到的验证码" maxlength="6" autocomplete="one-time-code">
        <button class="btn btn-outline btn-code" type="button" id="be_sendcode" onclick="PlayerApp.sendEmailIdentityCode()">获取验证码</button>
      </div>
      <div class="code-hint" id="be_hint"></div>
    `, `
      <button class="btn" onclick="PlayerApp.closeModal()">取消</button>
      <button class="btn btn-primary" onclick="PlayerApp.verifyCurrentEmail()">验证身份，下一步</button>
    `);
  }

  async function doUnbindEmail() {
    if (!user || !user.email) return toast('当前未绑定邮箱', 'warning');
    const payload = { token, email: user.email };
    const code = ((document.getElementById('be_code') || {}).value || '').trim();
    // 已通过身份验证（换绑流程）时用一次性票据即可解绑，无需重复收码
    if (emailChangeTicket) payload.changeTicket = emailChangeTicket;
    else if (code) payload.code = code;
    else { setCodeHint('be_hint', '请先验证当前邮箱身份', 'error'); return toast('请先验证当前邮箱身份', 'error'); }
    try {
      const data = await api('/api/me/unbind-email', { method: 'POST', body: JSON.stringify(payload) });
      user = data.user;
      emailChangeTicket = null;
      closeModal();
      toast('邮箱已解绑', 'success');
      switchTab('mine');
    } catch (e) { setCodeHint('be_hint', e.message, 'error'); toast(e.message, 'error'); }
  }

  async function sendRegCode() {
    await sendCodeFlow({
      email: (document.getElementById('reg_email') || {}).value,
      purpose: 'register', btnId: 'reg_sendcode', hintId: 'reg_hint',
    });
  }

  async function sendResetCode() {
    await sendCodeFlow({
      email: (document.getElementById('fp_email') || {}).value,
      purpose: 'reset', btnId: 'fp_sendcode', hintId: 'fp_hint',
    });
  }

  async function doResetPassword() {
    // 找回密码支持「邮箱 / 手机」两个渠道，按当前显示的渠道决定提交到哪个接口
    const phoneRow = document.getElementById('fp_phone_row');
    const isPhone = !!(phoneRow && phoneRow.style.display !== 'none');
    const code = ((document.getElementById('fp_code') || {}).value || '').trim();
    const newPwd = ((document.getElementById('fp_password') || {}).value || '');
    if (!code) return toast('请输入验证码', 'error');
    if (newPwd.length < 6) return toast('新密码至少 6 位', 'error');
    try {
      if (isPhone) {
        const phone = ((document.getElementById('fp_phone') || {}).value || '').trim();
        if (!/^1\d{10}$/.test(phone)) return toast('请输入正确的 11 位手机号', 'error');
        await api('/api/reset-password-by-phone', { method: 'POST', body: JSON.stringify({ phone, code, newPassword: newPwd }) });
      } else {
        const email = ((document.getElementById('fp_email') || {}).value || '').trim();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return toast('请输入正确的邮箱地址', 'error');
        await api('/api/reset-password', { method: 'POST', body: JSON.stringify({ email, code, newPassword: newPwd }) });
      }
      toast('密码重置成功，请用新密码登录', 'success');
      showView('login');
    } catch (e) {
      toast(e.message, 'error');
    }
  }


  let _codeTimers = {};
  function startCodeCountdown(btnId) {
    const btn = document.getElementById(btnId);
    if (!btn) return;
    if (_codeTimers[btnId]) clearInterval(_codeTimers[btnId]);
    let left = 60;
    btn.disabled = true;
    btn.textContent = left + ' 秒后重试';
    _codeTimers[btnId] = setInterval(function () {
      left--;
      if (left <= 0) {
        clearInterval(_codeTimers[btnId]);
        _codeTimers[btnId] = null;
        btn.disabled = false;
        btn.textContent = '获取验证码';
      } else {
        btn.textContent = left + ' 秒后重试';
      }
    }, 1000);
  }

  function doLogout() {
    token = '';
    user = null;
    localStorage.removeItem(TOKEN_KEY);
    if (refreshTimer) { clearInterval(refreshTimer); refreshTimer = null; }
    if (qrPollTimer) { clearInterval(qrPollTimer); qrPollTimer = null; }
    if (ws) { try { ws.close(); } catch (e) {} ws = null; }
    document.getElementById('login_password').value = '';
    history.replaceState(null, '', '/user/login');
    showView('login');
    toast('已退出登录');
  }

  // 扫码登录（PC 端生成二维码 + 轮询） =======

  async function startQRLogin() {
    if (qrPollTimer) { clearInterval(qrPollTimer); qrPollTimer = null; }
    const statusEl = document.getElementById('qrLoginStatus');
    const imgEl = document.getElementById('qrLoginImg');
    statusEl.textContent = '正在生成二维码…';
    try {
      const data = await api('/api/qr-login/start', { method: 'POST', body: '{}' });
      renderQR(imgEl, data.qrText);
      statusEl.textContent = '请用已登录的手机扫码，二维码 2 分钟内有效';
      // checkSecret 只在本设备内存中保留（不入二维码、不落盘），确保只有发起扫码的这台设备能兑换 token
      pollQR(data.loginId, statusEl, data.checkSecret);
    } catch (e) {
      statusEl.textContent = '生成失败：' + e.message;
    }
  }

  function refreshQRLogin() {
    if (qrPollTimer) { clearInterval(qrPollTimer); qrPollTimer = null; }
    startQRLogin();
  }

  function renderQR(img, text) {
    try {
      const qr = qrcode(0, 'M');
      qr.addData(text);
      qr.make();
      img.src = qr.createDataURL(8, 6); // cellSize 8 + margin 6，保证手机能清晰识别
    } catch (e) {
      console.error('二维码生成失败:', e);
    }
  }

  function pollQR(loginId, statusEl, checkSecret) {
    qrPollTimer = setInterval(async () => {
      try {
        const r = await api('/api/qr-login/check', { method: 'POST', body: JSON.stringify({ loginId, checkSecret }) });
        if (r.status === 'success') {
          clearInterval(qrPollTimer);
          qrPollTimer = null;
          token = r.token;
          user = r.user;
          localStorage.setItem(TOKEN_KEY, token);
          statusEl.textContent = '登录成功，正在进入…';
          toast('扫码登录成功', 'success');
          enterApp(resolveNextTab(), true);
          maybeShowNotice();
        } else if (r.status === 'expired') {
          clearInterval(qrPollTimer);
          qrPollTimer = null;
          statusEl.textContent = '二维码已过期，请点击下方按钮刷新';
        }
      } catch (e) {
        // 网络抖动忽略，等待下一次轮询
      }
    }, 2000);
  }

  // 手机扫码直达：确认登录
  async function confirmPendingQR() {
    if (!pendingLoginId) return;
    const loginId = pendingLoginId;
    pendingLoginId = null;
    try {
      await api('/api/qr-login/confirm', { method: 'POST', body: JSON.stringify({ token, loginId }) });
      toast('已确认，电脑端登录成功', 'success');
    } catch (e) {
      toast('扫码确认失败：' + e.message, 'error');
    }
  }

  // 赛事列表与报名 =======

  async function loadEvents(silent) {
    if (!silent) {
      document.getElementById("appBody").innerHTML = loadingHtml();
    }
    try {
      const data = await api('/api/tournaments');
      tournaments = data.tournaments || [];
      renderEvents();
    } catch (e) {
      document.getElementById('appBody').innerHTML = `
        <div class="p-empty">
          <div class="icon">&#128679;</div>
          <div>无法连接服务器<br><span style="font-size:12px;">${escapeHtml(e.message)}</span></div>
          <div style="margin-top:14px;"><button class="btn" onclick="PlayerApp.switchTab('events')">重试</button></div>
        </div>`;
    }
  }

  function statusBadge(t) {
    const map = {
      pending: ['待开始', 'badge-pending'],
      running: ['进行中', 'badge-running'],
      paused: ['已暂停', 'badge-paused'],
      finished: ['已结束', 'badge-finished'],
    };
    const [text, cls] = map[t.status] || ['未知', 'badge-pending'];
    return `<span class="badge ${cls}">${text}</span>`;
  }

  function getMyPlayer(t) {
    if (!user) return null;
    return (t.players || []).find(p => p.memberId === user.id) || null;
  }

  // 退赛规则（与服务器端 /api/withdraw 一致）：已开始 / 已结束 / 被淘汰 / 距开赛不足30分钟 均禁止退赛
  function canWithdraw(t, p) {
    if (!p) return { error: '未报名' };
    if (p.status === 'eliminated') return { error: '您已被淘汰，无法退赛' };
    if (t.status === 'finished') return { error: '比赛已结束，无法退赛' };
    if (t.status === 'running' || t.status === 'paused') {
      return { error: '比赛已开始，无法退赛' };
    }
    if (t.startTime) {
      const st = new Date(t.startTime).getTime();
      if (!isNaN(st) && Date.now() >= st - 30 * 60 * 1000) {
        return { error: '距开赛不足 30 分钟，无法退赛' };
      }
    }
    return { ok: true };
  }

  // 报名规则（与服务器端 /api/signup 一致）：已结束禁止；人数/桌数已满禁止；截止分钟；迟到注册窗口
  function canSignup(t) {
    if (!t) return { error: '比赛不存在' };
    if (t.status === 'finished') return { error: '比赛已结束，无法报名' };
    const players = t.players || [];
    if (t.maxPlayers > 0 && players.length >= t.maxPlayers) {
      return { error: `本场比赛人数已满（${players.length}/${t.maxPlayers}），无法报名` };
    }
    if (t.maxTables > 0) {
      const size = t.tableSize || 9;
      const maxTable = players.reduce((m, p) => Math.max(m, p.tableNo || 1), 0);
      if (maxTable >= t.maxTables) {
        const occupied = new Set(players.map(p => `${p.tableNo}_${p.seatNo}`));
        let hasFree = false;
        for (let tn = 1; tn <= maxTable && !hasFree; tn++) {
          for (let sn = 1; sn <= size; sn++) {
            if (!occupied.has(tn + '_' + sn)) { hasFree = true; break; }
          }
        }
        if (!hasFree) return { error: `本场比赛桌数已满（${maxTable}/${t.maxTables} 桌），无法报名` };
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
      if (lateReg > 0 && (t.currentLevel || 0) < lateReg) return { ok: true, late: true };
      return { error: '比赛已开始，无法报名' };
    }
    return { ok: true };
  }

  // Rebuy 规则（与服务器端 /api/rebuy 一致）：仅被淘汰选手、比赛进行中、截止级别内、未超次数上限
  function canRebuy(t, p) {
    if (!t) return { error: '比赛不存在' };
    if (!t.rebuyEnabled) return { error: '本场比赛未开启重买入（Rebuy）' };
    if (!p) return { error: '未报名' };
    if (p.status !== 'eliminated') return { error: '仅被淘汰的选手可 Rebuy' };
    if (t.status !== 'running') return { error: '比赛未在进行中，无法 Rebuy' };
    if ((t.currentLevel || 0) >= (t.rebuyMaxLevels || 6)) {
      return { error: `已超过 Rebuy 截止级别（Level ${t.rebuyMaxLevels}）` };
    }
    if ((t.rebuyMaxTimes || 0) > 0 && (p.rebuyCount || 0) >= t.rebuyMaxTimes) {
      return { error: `已达 Rebuy 次数上限（${t.rebuyMaxTimes} 次）` };
    }
    return { ok: true };
  }

  // Addon 规则（与服务器端 /api/addon 一致）：开启 / 在赛 / 截止级别内 / 次数上限内（默认每人 1 次）
  function canAddon(t, p) {
    if (!t) return { error: '比赛不存在' };
    if (!t.addonEnabled) return { error: '本场比赛未开启附加买入（Addon）' };
    if (!p) return { error: '未报名' };
    if (p.status === 'eliminated') return { error: '已淘汰选手请使用 Rebuy 重新买入' };
    if (t.status !== 'running') return { error: '比赛未在进行中，无法 Addon' };
    if ((t.currentLevel || 0) >= (t.addonMaxLevels || 6)) {
      return { error: `已超过 Addon 截止级别（Level ${t.addonMaxLevels}）` };
    }
    if ((t.addonMaxTimes || 0) > 0 && (p.addonCount || 0) >= t.addonMaxTimes) {
      return { error: `已达 Addon 次数上限（${t.addonMaxTimes} 次）` };
    }
    return { ok: true };
  }

  // 赛事规则摘要（人数上限/报名截止/迟到注册/Rebuy），展示在赛事卡片上
  function rulesLine(t) {
    const bits = [];
    if (t.maxPlayers > 0) bits.push(`上限 ${t.maxPlayers} 人`);
    if (t.maxTables > 0) bits.push(`最多 ${t.maxTables} 桌`);
    if (t.signupDeadlineMinutes > 0) bits.push(`报名截止开赛前 ${t.signupDeadlineMinutes} 分钟`);
    if (t.lateRegLevels > 0) bits.push(`迟到报名前 ${t.lateRegLevels} 级`);
    if (t.rebuyEnabled) {
      const rp = [];
      if (t.rebuyMaxLevels > 0) rp.push(`前 ${t.rebuyMaxLevels} 级`);
      if (t.rebuyMaxTimes > 0) rp.push(`限 ${t.rebuyMaxTimes} 次`);
      bits.push(`Rebuy${rp.length ? '（' + rp.join('，') + '）' : ''}`);
    }
    if (t.addonEnabled) {
      const ap = [];
      if (t.addonMaxLevels > 0) ap.push(`前 ${t.addonMaxLevels} 级`);
      if (t.addonMaxTimes > 0) ap.push(`限 ${t.addonMaxTimes} 次`);
      bits.push(`Addon${ap.length ? '（' + ap.join('，') + '）' : ''}`);
    }
    return bits.length ? bits.join(' · ') : '';
  }

  // 开赛时间显示（有开赛时间显示开赛时间，否则显示创建时间）
  function timeLine(t) {
    if (t.startTime && !isNaN(new Date(t.startTime).getTime())) {
      return `&#128368; 开赛 ${new Date(t.startTime).toLocaleString('zh-CN')}`;
    }
    if (t.createdAt) {
      return new Date(t.createdAt).toLocaleDateString('zh-CN') + ' ' + new Date(t.createdAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
    }
    return '';
  }

  // 开赛时间纯文本（供信息网格的「开赛」格使用，不带前缀文案）
  function timePlain(t) {
    if (t.startTime && !isNaN(new Date(t.startTime).getTime())) {
      return new Date(t.startTime).toLocaleString('zh-CN');
    }
    if (t.createdAt) {
      return new Date(t.createdAt).toLocaleString('zh-CN');
    }
    return '待定';
  }

  function renderEvents() {
    const el = document.getElementById('appBody');
    // 已结束的比赛：参加过的进入「历史成绩」，未参加的不再展示；赛事页只保留进行中/未开始
    const liveTournaments = tournaments.filter(t => t.status !== 'finished');
    if (!liveTournaments.length) {
      el.innerHTML = `
        <div class="p-notice">&#128161; 暂无可报名的比赛。已结束的比赛可在「我的 → 历史成绩」中查看你的名次与奖励。</div>
        <div class="p-empty"><div class="icon">&#127942;</div><div>暂无进行中的比赛</div></div>`;
      return;
    }

    // 未开始的比赛（可报名）优先展示
    const sorted = [...liveTournaments].sort((a, b) => {
      const ao = a.status === 'pending' ? 0 : 1;
      const bo = b.status === 'pending' ? 0 : 1;
      if (ao !== bo) return ao - bo;
      return new Date(b.createdAt) - new Date(a.createdAt);
    });

    let html = '';
    sorted.forEach((t, idx) => {
      const myPlayer = getMyPlayer(t);
      const playerCount = (t.players || []).length;
      const rl = rulesLine(t);
      const typeLabel = EVENT_TYPE_LABELS[t.type] || '日赛';
      const typeClass = t.type && t.type.startsWith('entertainment') ? 'type-entertainment' : 'type-regular';
      const tags = Array.isArray(t.tags) ? t.tags : [];
      html += `
        <article class="t-card ${myPlayer ? 'signed' : ''}">
          <span class="t-index">${String(idx + 1).padStart(2, '0')}</span>
          <div class="t-head">
            <span class="t-type-badge ${typeClass}">${escapeHtml(typeLabel)}</span>
            ${t.status === 'running' || t.status === 'paused' ? '<span class="t-live"><i></i>LIVE</span>' : ''}
            <span class="t-head-spacer"></span>
            ${statusBadge(t)}
          </div>
          <h3 class="t-name">${escapeHtml(t.name)}</h3>
          ${tags.length ? `<div class="t-tags">${tags.map(tag => `<span class="t-tag">${escapeHtml(tag)}</span>`).join('')}</div>` : ''}
          <div class="t-metrics" style="grid-template-columns:repeat(${entryBoxes(t).length + 2},minmax(0,1fr));">
            ${entryBoxes(t).map(b => `<div class="t-metric"><b>${b.name}</b><span>${b.name === '免费' ? '报名' : b.num + ' 张'}</span></div>`).join('')}
            <div class="t-metric"><b>${playerCount}${t.maxPlayers > 0 ? '<em>/' + t.maxPlayers + '</em>' : ''}</b><span>已报名</span></div>
            <div class="t-metric"><b>${(t.startingStack || 0).toLocaleString()}</b><span>起始筹码</span></div>
          </div>
          <div class="t-when"><span class="t-when-k">&#128336; 开赛</span><span class="t-when-v">${escapeHtml(timePlain(t))}</span></div>
          ${rl ? `<div class="t-rules">&#128204; ${rl}</div>` : ''}
          ${myPlayer ? `<div class="my-seat">&#128205; 第${myPlayer.tableNo}桌 · ${myPlayer.seatNo}号座</div>` : ''}
          <div class="t-actions">
            <button class="btn btn-sm t-detail-btn" onclick="PlayerApp.showTournamentDetail('${t.id}')">查看详情 <span class="arr">›</span></button>
            ${renderActions(t, myPlayer)}
          </div>
        </article>`;
    });
    el.innerHTML = html;
  }

  // 选手风采（相册式）：后台开启后展示，含照片 / 标签 / 口号 / 荣誉
  async function renderShowcase() {
    const el = document.getElementById('appBody');
    if (!el) return;
    // 离开/重进风采页：先停掉上一轮焦点轮播，避免定时器泄漏
    if (window._scTimer) { clearInterval(window._scTimer); window._scTimer = null; }
    el.innerHTML = '<div class="p-empty"><div class="icon">🌟</div><div>加载中…</div></div>';
    let items = [];
    let enabled = true;
    try {
      const data = await api('/api/showcase');
      enabled = !!data.enabled;
      items = Array.isArray(data.items) ? data.items : [];
    } catch (e) { /* 静默降级 */ }
    if (!enabled) {
      el.innerHTML = '<div class="p-empty"><div class="icon">🌟</div><div>风采栏目暂未开放</div></div>';
      return;
    }
    if (!items.length) {
      el.innerHTML = '<div class="p-empty"><div class="icon">🌟</div><div>暂无选手风采</div></div>';
      return;
    }
    // 统一的媒体 / 标签 / 荣誉片段，主卡与网格卡复用，避免重复模板
    const isImg = v => /^(data:image\/|https?:\/\/|\/api\/)/i.test(String(v || ''));
    const hasVideo = it => !!(it.video && /^(https?:\/\/|\/api\/)/i.test(String(it.video)));
    // 有视频 → <video>（照片作 poster）；否则图片 / emoji 回退
    const mediaOf = (it, cls) => hasVideo(it)
      ? `<video class="${cls || ''} sc-media-video" src="${it.video}" controls preload="metadata" playsinline
            ${it.videoMode === 'auto' ? 'autoplay' : ''} ${it.videoLoop ? 'loop' : ''} ${it.videoMuted ? 'muted' : ''}
            ${isImg(it.photo) ? `poster="${it.photo}"` : ''}></video>
         <button class="sc-fs-web" onclick="event.stopPropagation();PlayerApp.videoFs(this)" title="全屏播放">&#9974;</button>
         <span class="sc-video-badge">${it.videoMode === 'auto' ? '&#9654; 自动播放' : '&#127916; 视频'}</span>`
      : isImg(it.photo)
        ? `<img class="${cls || ''}" src="${it.photo}" alt="${escapeAttr(it.name || '')}" loading="lazy" onerror="this.remove()">`
        : `<div class="sc-photo-fallback">${it.photo ? escapeHtml(it.photo) : '&#127183;'}</div>`;
    const tagsOf = it => (Array.isArray(it.tags) ? it.tags : []).map(t => `<span class="sc-tag">${escapeHtml(t)}</span>`).join('');
    const achsOf = it => (Array.isArray(it.achievements) ? it.achievements : []).map(a => `<li>${escapeHtml(a)}</li>`).join('');
    const honorCount = items.reduce((n, it) => n + (Array.isArray(it.achievements) ? it.achievements.length : 0), 0);
    const tagCount = new Set(items.flatMap(it => (Array.isArray(it.tags) ? it.tags : []))).size;

    // 全部选手统一平铺为等权卡片（不再单独放大「焦点选手」，避免首屏只有一个人）
    const cards = items.map((it, i) => `
      <article class="sc-card" style="--i:${i}">
        <div class="sc-photo">
          ${mediaOf(it, 'sc-card-img')}
          <div class="sc-photo-glow"></div>
          <span class="sc-rank">${String(i + 1).padStart(2, '0')}</span>
          <div class="sc-photo-name">${escapeHtml(it.name || '')}</div>
        </div>
        <div class="sc-body">
          ${tagsOf(it) ? `<div class="sc-tags">${tagsOf(it)}</div>` : ''}
          ${it.slogan ? `<p class="sc-slogan">“${escapeHtml(it.slogan)}”</p>` : ''}
          ${achsOf(it) ? `<ul class="sc-achs">${achsOf(it)}</ul>` : ''}
        </div>
      </article>`).join('');

    if (window._scTimer) { clearInterval(window._scTimer); window._scTimer = null; } // 旧版焦点轮播定时器兜底清理

    el.innerHTML = `
      <header class="sc-hero">
        <div class="sc-hero-glow"></div>
        <div class="sc-hero-kicker">HALL OF FAME</div>
        <h2 class="sc-hero-title">选手风采</h2>
        <p class="sc-hero-sub">星光不问赶路人 · 每一手都是传奇</p>
        <div class="sc-hero-stats">
          <span><b>${items.length}</b>位选手</span>
          <span><b>${honorCount}</b>项荣誉</span>
          <span><b>${tagCount}</b>个标签</span>
        </div>
      </header>
      <div class="sc-grid">${cards}</div>`;
  }

  // 比赛详情 =======
  // 报名门票数：显式 0 = 免费；缺字段（老数据）仍按 1 张
  function entryTicketCount(t) {
    const raw = t && t.entryTickets;
    if (raw === undefined || raw === null || raw === '') return 1;
    return Math.max(0, parseInt(raw, 10) || 0);
  }
  // 报名门票是否命中当前用户的免票白名单：仅服务端下发的生效 types 有效；
  // 冠军赛/月赛/邀请赛为硬门槛赛事，白名单永不豁免。
  function entryTicketWaived(t) {
    const types = (user && Array.isArray(user.whitelistFreeTypes)) ? user.whitelistFreeTypes : [];
    if (!t || ['monthly', 'champion', 'invitational'].indexOf(t.type) >= 0) return false;
    const tt = String(t.type || '');
    return types.some(x => (x === 'entertainment' ? tt.indexOf('entertainment') === 0 : x === tt));
  }

  // 报名条件：只列实际需要的票种，不写「并扣」「免门票」等多余解释
  // entryBoxes：每个需要的票种单独一格（月票/冠军卡/邀请函为硬门槛，门票按需，可为 0 不显示）
  function entryBoxes(t) {
    const n = entryTicketCount(t);
    const boxes = [];
    if (t && t.type === 'monthly') boxes.push({ name: '月票', num: '1' });
    else if (t && t.type === 'champion') boxes.push({ name: '冠军卡', num: '1' });
    else if (t && t.type === 'invitational') boxes.push({ name: '邀请函', num: '1' });
    if (n > 0) boxes.push({ name: '门票', num: String(n) });
    if (!boxes.length) boxes.push({ name: '免费', num: '报名' });
    return boxes;
  }
  // 详情页整句：只列票种与张数
  function entryCondOf(t) {
    return entryBoxes(t).map(b => `${b.name} ${b.num}${b.name === '免费' ? '' : ' 张'}`).join(' + ');
  }
  // 卡片数字位：多票种时合并显示（如「月票1+门票1」），单票种显示票种名
  function entryCondShort(t) {
    const boxes = entryBoxes(t);
    if (boxes.length === 1) return boxes[0].name === '免费' ? '免费' : boxes[0].name;
    return boxes.map(b => b.name + b.num).join('+');
  }
  // 卡片小字：单硬门槛票种显示张数；多票种显示「共 N 种」；免费显示报名
  function entryCondSub(t) {
    const boxes = entryBoxes(t);
    if (boxes[0].name === '免费') return '报名';
    return boxes.length === 1 ? boxes[0].num + ' 张' : `共 ${boxes.length} 种`;
  }

  function showTournamentDetail(tid) {
    const t = tournaments.find(x => x.id === tid);
    if (!t) return;
    const players = t.players || [];
    const alive = players.filter(p => p.status !== 'eliminated');
    const eliminated = players.filter(p => p.status === 'eliminated');
    const myPlayer = getMyPlayer(t);
    const statusMap = { pending: '待开始', running: '进行中', paused: '已暂停', finished: '已结束' };
    const blinds = computeCurrentBlinds(t);
    const displayLevel = blinds.current;
    const nextLevel = blinds.next;
    const rebuyTotal = players.reduce((s, p) => s + (p.rebuyCount || 0), 0);
    const addonTotal = players.reduce((s, p) => s + (p.addonCount || 0), 0);

    // 当前级别信息卡（与后台/大屏同源：休息时 currentLevel 已推进到休息后级别，current 即显示级别）
    let levelHtml;
    if (displayLevel) {
      const levelLabel = t.isOnBreak ? '休息后级别' : '当前级别';
      levelHtml = `
        <div style="display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin:10px 0;">
          <div class="stat-box"><div class="num">${escapeHtml(displayLevel.name || ('Level ' + (blinds.levelIndex + 1)))}</div><div class="label">${levelLabel}</div></div>
          <div class="stat-box"><div class="num">${displayLevel.sb} / ${displayLevel.bb}</div><div class="label">盲注 SB/BB</div></div>
          <div class="stat-box"><div class="num">${displayLevel.ante || 0}</div><div class="label">前注 Ante</div></div>
          <div class="stat-box"><div class="num">${nextLevel ? nextLevel.sb + ' / ' + nextLevel.bb : '--'}</div><div class="label">下一级别</div></div>
        </div>`;
    } else {
      levelHtml = '<div style="font-size:12px;color:var(--color-text-dim);margin:10px 0;">比赛尚未开始，暂未进入盲注级别</div>';
    }

    // 人数统计
    const statBox = (num, label, color) => `
      <div style="background:var(--color-bg-2);border-radius:8px;padding:10px 4px;text-align:center;">
        <div style="font-size:18px;font-weight:800;${color ? 'color:' + color + ';' : ''}">${num}</div>
        <div style="font-size:11px;color:var(--color-text-dim);">${label}</div>
      </div>`;

    // 我的信息（已报名）
    let myHtml = '';
    if (myPlayer) {
      myHtml = `
        <div style="display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin:10px 0;">
          <div class="stat-box"><div class="num">${myPlayer.tableNo}桌/${myPlayer.seatNo}号</div><div class="label">我的桌位</div></div>
          <div class="stat-box"><div class="num">${(myPlayer.stack || 0).toLocaleString()}</div><div class="label">我的筹码</div></div>
          <div class="stat-box"><div class="num">${myPlayer.rebuyCount || 0}</div><div class="label">我的Rebuy</div></div>
          <div class="stat-box"><div class="num" style="${myPlayer.status === 'eliminated' ? 'color:#e74c3c;' : 'color:#2ecc71;'}">${myPlayer.status === 'eliminated' ? '已淘汰' : '在赛'}</div><div class="label">我的状态</div></div>
        </div>`;
    }

    // 奖励圈（玩家可见的奖励机制；无奖励时不显示）
    let rewardHtml = '';
    const payoutPlaces = Math.max(0, t.payoutPlaces || 0);
    const ptk = Array.isArray(t.payoutTickets) ? t.payoutTickets : [];
    const pmt = Array.isArray(t.payoutMonthlyTickets) ? t.payoutMonthlyTickets : [];
    const ppt = Array.isArray(t.payoutPoints) ? t.payoutPoints : [];
    const customRewards = Array.isArray(t.customRewards) ? t.customRewards : [];
    const hasFixedReward = payoutPlaces > 0 && (ptk.some(v => Number(v) > 0) || pmt.some(v => Number(v) > 0) || ppt.some(v => Number(v) > 0));
    const hasCustomReward = customRewards.length > 0 && customRewards.some(c => (c.values || []).some(v => Number(v) > 0));
    // 特殊奖品（文字，月赛常用）：只有文字，不自动发放，由管理员手动发
    const specialPrizes = Array.isArray(t.specialPrizes) ? t.specialPrizes : [];
    const specialPrizeAt = (i) => {
      const hit = specialPrizes.find(x => x && Number(x.place) === Number(i));
      return hit && hit.prize ? String(hit.prize).trim() : '';
    };
    const hasSpecial = specialPrizes.some(x => x && String(x.prize || '').trim());
    if (hasFixedReward || hasCustomReward || hasSpecial) {
      const showTickets = payoutPlaces > 0 && ptk.some(v => Number(v) > 0);
      const showMonthly = payoutPlaces > 0 && pmt.some(v => Number(v) > 0);
      const showPoints = payoutPlaces > 0 && ppt.some(v => Number(v) > 0);
      let rewardHeader = '<tr style="color:var(--color-text-dim);font-size:12px;border-bottom:1px solid var(--color-border);">' +
        '<th style="padding:6px 8px;text-align:center;">名次</th>' +
        (showTickets ? '<th style="padding:6px 8px;text-align:center;">奖励门票</th>' : '') +
        (showMonthly ? '<th style="padding:6px 8px;text-align:center;">月票</th>' : '') +
        (showPoints ? '<th style="padding:6px 8px;text-align:center;">奖励积分</th>' : '') +
        customRewards.map(c => `<th style="padding:6px 8px;text-align:center;">${escapeHtml(c.name || '自定义')}</th>`).join('') +
        (hasSpecial ? '<th style="padding:6px 8px;text-align:center;">🎁 特殊奖品</th>' : '') +
        '</tr>';
      let rewardRows = '';
      // 自定义奖励可能只在部分名次有值：行数取 payoutPlaces 与自定义奖励最大名次的上限，
      // 避免 custom-only（payoutPlaces=0）时出现表头有列却无数据行的空表。
      let maxCustomIdx = 0;
      customRewards.forEach(c => { (c.values || []).forEach((v, idx) => { if (Number(v) > 0 && idx + 1 > maxCustomIdx) maxCustomIdx = idx + 1; }); });
      const rowCount = Math.max(payoutPlaces, maxCustomIdx);
      for (let i = 1; i <= rowCount; i++) {
        const tk = Number(ptk[i - 1] || 0);
        const mt = Number(pmt[i - 1] || 0);
        const pt = Number(ppt[i - 1] || 0);
        const medal = i === 1 ? '🥇' : i === 2 ? '🥈' : i === 3 ? '🥉' : i;
        rewardRows += '<tr>' +
          `<td style="padding:6px 8px;text-align:center;">${medal}</td>` +
          (showTickets ? `<td style="padding:6px 8px;text-align:center;color:var(--color-blue);">${tk > 0 ? tk + ' 张' : '—'}</td>` : '') +
          (showMonthly ? `<td style="padding:6px 8px;text-align:center;color:var(--color-gold);">${mt > 0 ? mt + ' 张' : '—'}</td>` : '') +
          (showPoints ? `<td style="padding:6px 8px;text-align:center;color:var(--color-green);">${pt > 0 ? pt + ' 分' : '—'}</td>` : '') +
          customRewards.map(c => {
            const v = Number((c.values || [])[i - 1] || 0);
            return `<td style="padding:6px 8px;text-align:center;">${v > 0 ? v : '—'}</td>`;
          }).join('') +
          (hasSpecial ? `<td style="padding:6px 8px;text-align:center;">${escapeHtml(specialPrizeAt(i) || '—')}</td>` : '') +
          '</tr>';
      }
      rewardHtml = `
        <div class="section-title" style="font-size:14px;margin:14px 0 8px;">&#127942; 奖励圈${payoutPlaces > 0 ? `（前 ${payoutPlaces} 名）` : '（自定义奖励）'}${(t.placesAuto || t.rewardAuto || (t.type === 'entertainment_bounty' && t.dynamicRewards)) ? '<span style="margin-left:8px;font-size:11px;color:var(--color-gold);border:1px solid rgba(201,162,75,0.5);border-radius:999px;padding:1px 7px;vertical-align:middle;">随报名人数自动更新</span>' : ''}</div>
        <div style="overflow-x:auto;">
          <table style="width:100%;border-collapse:collapse;font-size:13px;">
            <thead>${rewardHeader}</thead>
            <tbody>${rewardRows}</tbody>
          </table>
        </div>
        ${hasSpecial ? '<div style="margin-top:8px;font-size:12px;color:var(--color-text-dim);line-height:1.6;">🎁 特殊奖品为实物 / 定制奖品，<b>赛后由俱乐部管理员手动发放</b>（不从账户自动扣除，随奖品实物领取）。</div>' : ''}`;
    }

    // 参赛人员名单（按桌位排序）
    let rowsHtml = '';
    if (players.length === 0) {
      rowsHtml = '<div class="list-item" style="text-align:center;color:var(--color-text-dim);font-size:12px;">暂无参赛人员</div>';
    } else {
      const sorted = [...players].sort((a, b) => (a.tableNo || 1) - (b.tableNo || 1) || (a.seatNo || 1) - (b.seatNo || 1));
      rowsHtml = sorted.map(p => {
        const isMe = myPlayer && p.memberId === myPlayer.memberId;
        const elim = p.status === 'eliminated';
        return `
          <div class="list-item" style="${elim ? 'opacity:.55;' : ''}${isMe ? 'border:1px solid var(--color-gold);' : ''}">
            <div class="list-item-head">
              <span class="list-item-title" style="display:flex;align-items:center;gap:8px;">${avatarHtml({ avatar: p.avatar, nickname: p.name }, 'p-avatar-sm')}<span>${isMe ? '⭐ ' : ''}${escapeHtml(p.name)}${isMe ? '（我）' : ''}</span></span>
              <span class="tx-amount ${elim ? '' : 'plus'}">${elim ? '已淘汰' : '在赛'}</span>
            </div>
            <div class="list-item-sub">第${p.tableNo}桌 ${p.seatNo}号 · 筹码 ${(p.stack || 0).toLocaleString()}${p.rebuyCount ? ' · Rebuy×' + p.rebuyCount : ''}${p.addonCount ? ' · Addon×' + p.addonCount : ''}</div>
          </div>`;
      }).join('');
    }

    const detailTypeLabel = EVENT_TYPE_LABELS[t.type] || '日赛';
    const detailTypeClass = t.type && t.type.startsWith('entertainment') ? 'type-entertainment' : 'type-regular';
    const detailTags = Array.isArray(t.tags) ? t.tags : [];
    showModalHtmlTitle(`${escapeHtml(t.name)} <span class="t-type-badge ${detailTypeClass}">${escapeHtml(detailTypeLabel)}</span>`, `
      <div style="text-align:center;margin-bottom:10px;">
        <span class="badge badge-running" style="display:inline-block;margin-bottom:6px;">${statusMap[t.status] || t.status}</span>
        <div style="font-size:12px;color:var(--color-text-dim);">
          ${t.startTime ? '&#128368; 开赛 ' + new Date(t.startTime).toLocaleString('zh-CN') + ' · ' : ''}
          ${t.blindStructureName ? '盲注: ' + escapeHtml(t.blindStructureName) + ' · ' : ''}
          起始 ${(t.startingStack || 0).toLocaleString()} · ${formatLevelDurations(t)}
        </div>
        ${detailTags.length ? `<div class="t-tags" style="justify-content:center;margin-top:8px;">${detailTags.map(tag => `<span class="t-tag">${escapeHtml(tag)}</span>`).join('')}</div>` : ''}
      </div>
      <div style="display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin:10px 0;">
        ${statBox(players.length, '报名人数', 'var(--color-blue)')}
        ${statBox(alive.length, '剩余', 'var(--color-green)')}
        ${statBox(eliminated.length, '淘汰', 'var(--color-red)')}
        ${statBox(new Set(players.map(p => p.tableNo || 1)).size, '桌数')}
        ${statBox(rebuyTotal, '总Rebuy')}
        ${statBox(addonTotal, '总Addon')}
      </div>
      ${levelHtml}
      <div style="margin:10px 0 2px;padding:9px 12px;border-radius:8px;background:rgba(124,92,255,.08);border:1px solid rgba(124,92,255,.25);font-size:12.5px;line-height:1.7;">
        <span style="color:var(--color-text-dim);">&#127915; 报名条件</span>：<b style="color:var(--color-gold);">${escapeHtml(entryCondOf(t))}</b>
      </div>
      ${myHtml}
      ${rewardHtml}
      ${!rewardHtml && (t.placesAuto || t.rewardAuto || (t.type === 'entertainment_bounty' && t.dynamicRewards)) ? `
      <div class="section-title" style="font-size:14px;margin:14px 0 8px;">&#127942; 奖励圈 <span style="margin-left:8px;font-size:11px;color:var(--color-gold);border:1px solid rgba(201,162,75,0.5);border-radius:999px;padding:1px 7px;vertical-align:middle;">随报名人数自动更新</span></div>
      <div style="font-size:12px;color:var(--color-text-dim);padding:10px;border:1px dashed var(--color-border);border-radius:8px;text-align:center;">报名开始后按人数自动生成进圈名次与奖励，报名 / Rebuy / Addon / 退赛实时更新</div>` : ''}
      <div class="section-title" style="font-size:14px;margin-top:12px;">&#128101; 参赛人员（${players.length} 人）</div>
      ${rowsHtml}
    `, '<button class="btn" onclick="PlayerApp.closeModal()">关闭</button>');
  }

  function renderActions(t, myPlayer) {
    if (!myPlayer) {
      const sc = canSignup(t);
      if (sc.error) return `<span style="font-size:12px;color:var(--color-text-dim);flex:1;">${escapeHtml(sc.error)}</span>`;
      return `<button class="btn btn-gold" onclick="PlayerApp.showSignupModal('${t.id}')">${sc.late ? '迟到报名' : '报 名'}</button>`;
    }
    const actions = [];
    // 重买入（专业规则：仅被淘汰选手、比赛进行中、截止级别内、未超次数上限）
    if (canRebuy(t, myPlayer).ok) {
      actions.push(`<button class="btn btn-warning btn-sm" onclick="PlayerApp.doRebuy('${t.id}')">Rebuy ${Math.max(1, t.rebuyTickets || 1)}张</button>`);
    }
    // 附加买入（专业规则：在赛选手、比赛进行中、截止级别内、限次）
    if (canAddon(t, myPlayer).ok) {
      actions.push(`<button class="btn btn-warning btn-sm" onclick="PlayerApp.doAddon('${t.id}')">Addon ${Math.max(1, t.addonTickets || 1)}张</button>`);
    }
    // 退赛：仅未开始、未被淘汰且未进入30分钟禁退窗口时可用
    const wd = canWithdraw(t, myPlayer);
    if (wd.ok) {
      actions.push(`<button class="btn btn-danger btn-sm" onclick="PlayerApp.doWithdraw('${t.id}')">退赛</button>`);
    } else if (myPlayer.status === 'eliminated') {
      const rb = canRebuy(t, myPlayer);
      actions.push(`<span style="font-size:12px;color:var(--color-text-dim);flex:1;">已淘汰${rb.error ? '，' + rb.error : ''}</span>`);
    } else if (t.status === 'pending' && wd.error.includes('30 分钟')) {
      actions.push('<span style="font-size:12px;color:var(--color-orange, #ffb74d);flex:1;">距开赛不足30分钟，无法退赛</span>');
    }
    if (!actions.length) {
      const hint = (t.status === 'running' || t.status === 'paused') ? '在赛' : '已报名，等待开赛';
      actions.push(`<span style="font-size:12px;color:var(--color-text-dim);flex:1;">${hint}</span>`);
    }
    return actions.join('');
  }

  // 报名弹窗（票制：门票 或 冠军赛=门票+冠军卡；邀请赛=验证邀请函 + 按赛事设置扣门票）
  function showSignupModal(tid) {
    const t = tournaments.find(x => x.id === tid);
    if (!t) return;
    if (!user) return toast('请先登录', 'error');
    const isChampionTournament = t.type === 'champion';
    const isInvitational = t.type === 'invitational';
    const isMonthly = t.type === 'monthly';
    // 报名门票数：所有赛事都允许 0（0 = 免费报名）；缺字段（老数据）仍按 1 张
    const needTickets = entryTicketCount(t);
    const ticketWaived = entryTicketWaived(t);
    // 多门店：报名 / Rebuy / Addon 消耗「赛事举办门店」的门票（门店隔离，不可跨店）
    const tStoreId = t.storeId || '';
    const ticketAtStore = (() => {
      if (!tStoreId || !Array.isArray(user.storeAssetList)) return user.tickets || 0;
      const s = user.storeAssetList.find(x => x.storeId === tStoreId);
      return s ? (Number(s.ticket) || 0) : 0;
    })();
    const tStoreName = (() => {
      if (!tStoreId || !Array.isArray(cachedStores)) return '';
      const s = cachedStores.find(x => x.id === tStoreId);
      return s ? s.name : '';
    })();
    const storeTag = tStoreName ? `（${tStoreName}门店）` : '';
    const myTickets = ticketAtStore;
    const myChampionCards = user.championCards || 0;
    const myMonthly = user.monthlyTickets || 0;
    const myInvites = (user.invitations || []).filter(x => x && !x.used && String(x.tid) === String(tid));
    let insufficient, feeHeader, feeName, feeDesc, payBalHtml, warnHtml, inviteHtml = '';
    if (isInvitational) {
      const noInvite = myInvites.length === 0;
      const ticketShort = needTickets > 0 && myTickets < needTickets;
      insufficient = noInvite || ticketShort;
      feeHeader = needTickets > 0
        ? `本场为<strong style="color:#3b82f6;">📩 邀请赛</strong>，需 <b style="color:#3b82f6;">验证邀请函</b> 并消耗 <b style="color:var(--color-gold);">${needTickets} 张门票</b>`
        : `本场为<strong style="color:#3b82f6;">📩 邀请赛</strong>，仅需 <b style="color:#3b82f6;">验证邀请函</b>（本场不扣门票）`;
      feeName = needTickets > 0 ? '邀请函 + 门票支付' : '邀请函验证';
      feeDesc = needTickets > 0
        ? `报名将作废本场邀请函，并消耗 ${needTickets} 张门票`
        : '报名将作废本场邀请函，不扣门票';
      payBalHtml = `📩 ${(user.invitations || []).filter(x => !x.used).length} · 🎫 ${myTickets}`;
      const invNote = noInvite
        ? '您还没有本场的未使用邀请函：请先联系管理员发放本场邀请函（管理员在后台「会员管理 → 发邀请函」）。'
        : `将使用邀请码 <code>${escapeHtml(myInvites[0].code)}</code> 报名本场，报名后邀请函自动作废；退赛将返还邀请函${needTickets > 0 ? '与门票' : ''}。`;
      inviteHtml = `<div style="margin-top:10px;padding:10px 12px;border-radius:8px;background:${noInvite ? 'rgba(255,82,82,0.1)' : 'rgba(59,130,246,0.08)'};border:1px solid ${noInvite ? 'rgba(255,82,82,0.3)' : 'rgba(59,130,246,0.25)'};font-size:13px;color:${noInvite ? 'var(--color-red)' : 'var(--color-text)'};">${noInvite ? '&#9888; ' : '📩 '}${invNote}</div>`;
      warnHtml = ticketShort
        ? `<div style="margin-top:10px;padding:10px 12px;border-radius:8px;background:rgba(255,82,82,0.1);border:1px solid rgba(255,82,82,0.3);font-size:13px;color:var(--color-red);">&#9888; 门票不足：本场邀请赛报名需 ${needTickets} 张门票（邀请函已就绪），当前${storeTag}门票 ${myTickets} 张。请在对应门店用余额兑换门票后再来报名。</div>`
        : '';
    } else if (isChampionTournament) {
      insufficient = myChampionCards < 1 || myTickets < needTickets;
      feeHeader = `本场为<strong style="color:#FF8F00;">🏆 冠军赛</strong>，需消耗 <b style="color:#FF8F00;">${needTickets} 张门票 + 1 张冠军卡</b>`;
      feeName = '门票 + 冠军卡支付';
      feeDesc = `报名将消耗 ${needTickets} 张门票 和 1 张冠军卡`;
      payBalHtml = `🎫 ${myTickets} · 🏆 ${myChampionCards}`;
      const championShort = [];
      if (myChampionCards < 1) championShort.push(`需 1 张冠军卡（当前 ${myChampionCards} 张，日赛冠军获得）`);
      if (needTickets > 0 && myTickets < needTickets) championShort.push(`需${storeTag}门票 ${needTickets} 张（当前 ${myTickets} 张，可在对应门店用余额兑换）`);
      warnHtml = `<div style="margin-top:10px;padding:10px 12px;border-radius:8px;background:rgba(255,82,82,0.1);border:1px solid rgba(255,82,82,0.3);font-size:13px;color:var(--color-red);">&#9888; 冠军赛报名条件不足：${championShort.join('；')}。</div>`;
    } else if (isMonthly) {
      // 月赛：月票为硬门槛，门票按赛事设置可选
      const monthlyShort = myMonthly < 1;
      const ticketShort = needTickets > 0 && !ticketWaived && myTickets < needTickets;
      insufficient = monthlyShort || ticketShort;
      feeHeader = `本场为<strong style="color:#7C5CFF;">📅 月赛</strong>，需消耗 <b style="color:#7C5CFF;">1 张月票</b>${needTickets > 0 ? ` + <b style="color:var(--color-gold);">${needTickets} 张门票</b>` : '（不额外收门票）'}`;
      feeName = needTickets > 0 ? '月票 + 门票支付' : '月票支付';
      feeDesc = needTickets > 0 ? `报名将消耗 1 张月票 和 ${needTickets} 张门票` : '报名将消耗 1 张月票（本场不收门票）';
      payBalHtml = `📅 ${myMonthly} · 🎫 ${myTickets}`;
      warnHtml = insufficient
        ? `<div style="margin-top:10px;padding:10px 12px;border-radius:8px;background:rgba(255,82,82,0.1);border:1px solid rgba(255,82,82,0.3);font-size:13px;color:var(--color-red);">&#9888; 月赛报名条件不足：${monthlyShort ? `需 1 张月票（当前 ${myMonthly} 张，可通过赛事奖励获得）` : ''}${monthlyShort && ticketShort ? '、' : ''}${ticketShort ? `需${storeTag}门票 ${needTickets} 张（当前 ${myTickets} 张，可在对应门店用余额兑换）` : ''}。</div>`
        : '';
    } else if (ticketWaived && needTickets > 0) {
      // 白名单：只对所选赛事类型免报名门票，Rebuy / Addon 仍照常扣票
      insufficient = false;
      feeHeader = `本场 <b style="color:var(--color-green);">白名单免报名门票</b>`;
      feeName = '白名单免门票';
      feeDesc = '报名不扣门票；Rebuy / Addon 仍按赛事设置扣票';
      payBalHtml = '免票';
      warnHtml = '';
    } else {
      // 普通赛事：门票可设为 0 = 免费报名
      insufficient = needTickets > 0 && myTickets < needTickets;
      if (needTickets > 0) {
        feeHeader = `需门票 <b style="color:var(--color-gold);">${needTickets} 张</b>`;
        feeName = '门票支付';
        feeDesc = `报名将消耗 ${needTickets} 张门票`;
        payBalHtml = `${myTickets} 张`;
        warnHtml = `<div style="margin-top:10px;padding:10px 12px;border-radius:8px;background:rgba(255,82,82,0.1);border:1px solid rgba(255,82,82,0.3);font-size:13px;color:var(--color-red);">&#9888; 门票不足：报名需 ${needTickets} 张，当前${storeTag}门票 ${myTickets} 张。请在对应门店用余额兑换门票后再来报名。</div>`;
      } else {
        feeHeader = `本场 <b style="color:var(--color-green);">免费报名</b>（不扣门票）`;
        feeName = '免费报名';
        feeDesc = '本场未设置报名门票，报名不扣任何门票';
        payBalHtml = '免费';
        warnHtml = '';
      }
    }

    // 二次校验：弹窗打开这一刻再确认报名条件（列表渲染后条件可能已变化：人满 / 桌满 / 过了截止时间 / 迟到窗口关闭）
    const sc = canSignup(t);
    const blocked = !!sc.error;
    const ruleNotes = [];
    if (t.maxPlayers > 0) ruleNotes.push(`最多报名 ${t.maxPlayers} 人（当前 ${(t.players || []).length} 人）`);
    if (t.maxTables > 0) ruleNotes.push(`最多 ${t.maxTables} 桌`);
    if (t.signupDeadlineMinutes > 0) ruleNotes.push(`开赛前 ${t.signupDeadlineMinutes} 分钟截止报名`);
    if (t.lateRegLevels > 0) ruleNotes.push(`开赛后前 ${t.lateRegLevels} 个级别仍可迟到报名`);
    if (t.rebuyEnabled) ruleNotes.push(`被淘汰后可在前 ${t.rebuyMaxLevels || 6} 个级别内 Rebuy（${t.rebuyMaxTimes > 0 ? '限 ' + t.rebuyMaxTimes + ' 次' : '次数不限'}，每次 ${Math.max(1, t.rebuyTickets || 1)} 张）`);
    if (t.addonEnabled) ruleNotes.push(`在赛选手可在前 ${t.addonMaxLevels || 6} 个级别内 Addon 补充筹码（${t.addonMaxTimes > 0 ? '限 ' + t.addonMaxTimes + ' 次' : '次数不限'}，每次 ${Math.max(1, t.addonTickets || 1)} 张）`);

    if (t.type === 'daily') ruleNotes.push('🏆 本场为日常赛，冠军将额外获得 1 张冠军卡');

    showModal(`报名「${escapeHtml(t.name)}」`, `
      <div style="font-size:13px;color:var(--color-text-dim);margin-bottom:12px;">
        ${feeHeader}
        ${t.startTime ? `，开赛时间 <b style="color:var(--color-gold);">${new Date(t.startTime).toLocaleString('zh-CN')}</b>` : ''}
        ，自动安排桌位
      </div>
      <div class="pay-options">
        <div class="pay-option selected">
          <div class="radio"></div>
          <div><div class="pay-name">${feeName}</div><div class="pay-desc">${feeDesc}</div></div>
          <div class="pay-bal">${payBalHtml}</div>
        </div>
      </div>
      ${blocked ? `
        <div style="margin-top:10px;padding:10px 12px;border-radius:8px;background:rgba(255,82,82,0.1);border:1px solid rgba(255,82,82,0.3);font-size:13px;color:var(--color-red);">
          &#9888; ${escapeHtml(sc.error)}
        </div>` : ''}
      ${insufficient ? warnHtml : ''}
      ${inviteHtml}
      <div class="rule-note" style="margin-top:12px;padding:10px 12px;border-radius:8px;background:rgba(255,183,77,0.08);border:1px solid rgba(255,183,77,0.25);font-size:12px;color:var(--color-text-dim);line-height:1.8;">
        ${ruleNotes.length ? `<div>&#128204; ${ruleNotes.join('<br>&#128204; ')}</div>` : ''}
        <div style="margin-top:${ruleNotes.length ? 6 : 0}px;">&#128221; 退赛规则：距开赛不足 30 分钟、比赛开始后或被淘汰后，将无法退赛退款；开赛 30 分钟前可随时退赛，报名消耗的门票 / 冠军卡 / 邀请函将全额返还。</div>
      </div>
    `, `
      <button class="btn" onclick="PlayerApp.closeModal()">取消</button>
      <button class="btn btn-gold" onclick="PlayerApp.doSignup('${t.id}')" ${(insufficient || blocked) ? 'disabled style="opacity:.5;"' : ''}>确认报名</button>
    `);
  }

  async function doSignup(tid) {
    closeModal();
    try {
      const data = await api('/api/signup', { method: 'POST', body: JSON.stringify({ token, tournamentId: tid }) });
      user = data.user;
      const wlNote = data.player && data.player.freeReason ? `（白名单免门票 · ${data.player.freeReason}）` : '';
      const payNote = data.player && data.player.paymentMethod === 'invitation'
        ? `（邀请函 ${data.player.inviteCode || ''}）`
        : (data.player && data.player.paymentMethod === 'invitation_ticket'
          ? `（邀请函 ${data.player.inviteCode || ''} + ${Number(data.player.entryTicketsPaid) || 0} 张门票）`
          : (data.player && data.player.paymentMethod === 'champion_card' ? '（门票 + 冠军卡）'
            : (data.player && data.player.paymentMethod === 'monthly_ticket' ? `（1 张月票${Number(data.player.entryTicketsPaid) > 0 ? ' + ' + Number(data.player.entryTicketsPaid) + ' 张门票' : ''}）` : '')));
      toast(`报名成功！您在第${data.player.tableNo}桌 ${data.player.seatNo}号座${wlNote}${payNote}`, 'success');
      loadEvents(true);
    } catch (e) {
      toast(e.message, 'error');
    }
  }

  async function doWithdraw(tid) {
    const t = tournaments.find(x => x.id === tid);
    if (!t) return;
    showModal('确认退赛', `
      <div style="font-size:14px;line-height:1.7;">
        确定退出比赛「${escapeHtml(t.name)}」吗？<br>
        <span style="color:var(--color-text-dim);font-size:13px;">报名所扣门票将按原支付方式退回账户。</span>
      </div>
    `, `
      <button class="btn" onclick="PlayerApp.closeModal()">取消</button>
      <button class="btn btn-danger" onclick="PlayerApp.confirmWithdraw('${t.id}')">确认退赛</button>
    `);
  }

  async function confirmWithdraw(tid) {
    closeModal();
    try {
      const data = await api('/api/withdraw', { method: 'POST', body: JSON.stringify({ token, tournamentId: tid }) });
      user = data.user;
      toast('已退赛，费用已退回', 'success');
      loadEvents(true);
    } catch (e) {
      toast(e.message, 'error');
    }
  }

  async function doRebuy(tid) {
    const t = tournaments.find(x => x.id === tid);
    if (!t) return;
    const myPlayer = getMyPlayer(t);
    const check = canRebuy(t, myPlayer);
    if (check.error) return toast(check.error, 'error');
    showModal('重买入（Rebuy）', `
      <div style="font-size:14px;line-height:1.7;">
        确认重买入「${escapeHtml(t.name)}」？<br>
        将扣减门票 <b style="color:var(--color-red);">${Math.max(1, t.rebuyTickets || 1)} 张</b>（当前举办门店 ${storeTicketOf(t)} 张），
        筹码重置为起始筹码 <b>${(t.startingStack || 0).toLocaleString()}</b>。
      </div>
    `, `
      <button class="btn" onclick="PlayerApp.closeModal()">取消</button>
      <button class="btn btn-warning" onclick="PlayerApp.confirmRebuy('${t.id}')">确认 Rebuy</button>
    `);
  }

  async function confirmRebuy(tid) {
    closeModal();
    try {
      const data = await api('/api/rebuy', { method: 'POST', body: JSON.stringify({ token, tournamentId: tid }) });
      user = data.user;
      toast('Rebuy 成功', 'success');
      loadEvents(true);
    } catch (e) {
      toast(e.message, 'error');
    }
  }

  async function doAddon(tid) {
    const t = tournaments.find(x => x.id === tid);
    if (!t) return;
    const myPlayer = getMyPlayer(t);
    // 统一 Addon 规则预校验（开启 / 在赛 / 截止级别内 / 次数上限内）
    const check = canAddon(t, myPlayer);
    if (check.error) return toast(check.error, 'error');
    showModal('附加买入（Addon）', `
      <div style="font-size:14px;line-height:1.7;">
        确认附加买入「${escapeHtml(t.name)}」？<br>
        将扣减门票 <b style="color:var(--color-red);">${Math.max(1, t.addonTickets || 1)} 张</b>（当前举办门店 ${storeTicketOf(t)} 张），
        额外获得筹码 <b>${(t.addonStack || t.startingStack || 0).toLocaleString()}</b>。<br>
        <span style="font-size:12px;color:var(--color-text-dim);">
          &#128204; 截止前 ${t.addonMaxLevels || 6} 个级别 · 限 ${(t.addonMaxTimes || 0) > 0 ? t.addonMaxTimes + ' 次' : '不限次数'}
        </span>
      </div>
    `, `
      <button class="btn" onclick="PlayerApp.closeModal()">取消</button>
      <button class="btn btn-warning" onclick="PlayerApp.confirmAddon('${t.id}')">确认 Addon</button>
    `);
  }

  async function confirmAddon(tid) {
    closeModal();
    try {
      const data = await api('/api/addon', { method: 'POST', body: JSON.stringify({ token, tournamentId: tid }) });
      user = data.user;
      toast('Addon 成功', 'success');
      loadEvents(true);
    } catch (e) {
      toast(e.message, 'error');
    }
  }

  // 我的 =======

  // 「我的」页：自定义积分（大师积分等）——与内置积分分开呈现，避免混淆。
  // 后台每新增一个积分类型（独立榜单），这里就会出现一张卡（即使是 0 分），让选手知道榜单存在。
  function mineScoresHtml() {
    const sv = (user && user.scoreView) || null;
    // showInMine=false 的独立榜单不在「我的」页展示（排名页仍可切换查看）
    const types = ((user && user.scoreTypes) || []).filter(t => t && !t.archived && t.showInMine !== false);
    if (!types.length) return '';
    const seasonName = (user && user.seasonName) || '本赛季';
    const cards = types.map(t => {
      const life = Number(((sv && sv.lifetime) || {})[t.id]) || 0;
      const sea = Number(((sv && sv.season) || {})[t.id]) || 0;
      return `<div class="score-card">
          <div class="sc-head"><span class="sc-ico">${escapeHtml(t.icon || '⭐')}</span><span class="sc-nm">${escapeHtml(t.name)}</span></div>
          <div class="sc-num">${life}<span class="sc-unit">分</span></div>
          <div class="sc-sea">${escapeHtml(seasonName)} ${sea}</div>
        </div>`;
    }).join('');
    return `
      <div class="section-title" style="margin-top:14px;">&#127942; 独立榜单</div>
      <div class="score-cards">${cards}</div>
      <div class="mine-note">由赛事名次奖励发放 · 不影响段位</div>`;
  }

  async function renderMine() {
    const el = document.getElementById('appBody');
    try {
      // 刷新用户信息（余额/门票/流水/历史成绩）
      const data = await api('/api/me?token=' + encodeURIComponent(token));
      user = data.user;
      // 实时同步：同时刷新赛事列表，保证「我的比赛」座位/级别/状态随管理端即时更新
      // （tournaments 全局此前仅在 loadEvents 时刷新，停留在"我的"页会因旧数据看不到实时变动）
      const tdata = await api('/api/tournaments');
      tournaments = tdata.tournaments || [];
    } catch (e) {
      if (e.status === 401 || e.status === 403) {
        toast(e.status === 403 ? '账号已被禁用，请联系管理员' : '登录已失效，请重新登录', 'warning');
        return doLogout();
      }
      // 网络异常：展示错误而非白屏
      el.innerHTML = `
        <div class="p-empty">
          <div class="icon">&#128679;</div>
          <div>无法连接服务器<br><span style="font-size:12px;">${escapeHtml(e.message || '网络异常')}</span></div>
          <div style="margin-top:14px;"><button class="btn" onclick="PlayerApp.switchTab('mine')">重试</button></div>
        </div>`;
      return;
    }
    if (!user) {
      el.innerHTML = `<div class="p-empty"><div class="icon">&#128274;</div><div>请先登录</div></div>`;
      return;
    }

    // 我的比赛（已结束的进入历史成绩，不在此处展示）
    const myTournaments = tournaments.filter(t => getMyPlayer(t) && t.status !== 'finished');
    // 流水零限制：完整展示（服务端已按「新→旧」存放），不按条数截断
    const txs = (user.transactions || []);
    const stats = user.stats || { participations: 0, cashes: 0, wins: 0, points: 0 };
    const memberNo = user.memberNo ? String(user.memberNo).padStart(7, '0') : '';
    const txTypeMap = {
      recharge: '充值', ticket_issue: '发门票', ticket_deduct: '扣门票',
      monthly_ticket_issue: '发月票', monthly_ticket_deduct: '扣月票', monthly_ticket_award: '奖励月票',
      signup: '报名', refund: '退赛退款',
      ticket_use: '使用门票', ticket_refund: '返还门票', rebuy: 'Rebuy', addon: 'Addon',
      ticket_exchange: '余额兑换门票', ticket_award: '奖励门票', points_award: '奖励积分',
      champion_card_award: '冠军卡', champion_card_use: '使用冠军卡', champion_card_deduct: '扣冠军卡',
      invitation_issue: '邀请函', invitation_use: '使用邀请函', invitation_refund: '返还邀请函',
      manual_adjust: '人工调账', consume: '消费核销', week_ticket_issue: '发周票', week_ticket_deduct: '扣周票',
      balance_deduct: '扣余额',
    };

    const tier = user.tier || null;
    const seasonName = user.seasonName || '';
    const seasonPoints = (typeof stats.seasonPoints === 'number') ? stats.seasonPoints : null;
    // 双口径统计：season = 本赛季（默认展示赛季）｜ lifetime = 全部累计
    const statSeason = (stats && stats.season) || {};
    const statLife = (stats && stats.lifetime) || {};
    const _pick = (o, k, d) => (o && typeof o[k] === 'number') ? o[k] : d;
    const sPart = _pick(statSeason, 'participations', stats.participations || 0);
    const sCash = _pick(statSeason, 'cashes', stats.cashes || 0);
    const sWin = _pick(statSeason, 'wins', stats.wins || 0);
    const sPts = _pick(statSeason, 'points', stats.points || 0);
    const lPart = _pick(statLife, 'participations', stats.participations || 0);
    const lCash = _pick(statLife, 'cashes', stats.cashes || 0);
    const lWin = _pick(statLife, 'wins', stats.wins || 0);
    const lPts = _pick(statLife, 'points', stats.points || 0);
    const seasonScope = seasonName || '本赛季';
    const hasSeasonScope = !!(user.seasonId && user.seasonId !== '__all__');
    const tierBadge = tier
      ? `<span class="tier-badge" style="color:${tier.tierColor};border-color:${tier.tierColor};">
           ${tier.tierIcon} ${tier.tierName}
         </span>`
      : '';
    let html = `
      <div class="mine-card">
        <div class="mine-head">
          <div class="mine-profile">
            <div class="mine-avatar" onclick="PlayerApp.showEditProfileModal()" title="点击头像编辑资料">${avatarHtml(user)}</div>
            <div class="mine-head-main">
              <div class="mine-name"><span class="mine-nick" onclick="PlayerApp.showEditProfileModal()" title="点击昵称编辑资料">${escapeHtml(user.nickname)}</span> <span class="mine-no">#${memberNo}</span></div>
              <div class="mine-row mine-row-acct">
                <span class="mine-acct">@${escapeHtml(user.username || '-')}${user.usernameChanged ? '<i class="mine-flag">已改</i>' : ''}</span>
                ${tierBadge}
              </div>
              <div class="mine-row mine-row-date">&#128197; ${new Date(user.createdAt).toLocaleDateString('zh-CN')} 注册</div>
            </div>
          </div>
          <div class="mine-head-actions">
            <button class="btn btn-sm" onclick="PlayerApp.showNoticeModal()" title="查看公告"><span class="mha-ico">&#128226;</span><span class="mha-txt">公告</span></button>
            <button class="btn btn-sm btn-outline" onclick="PlayerApp.showAccountSettingsModal()" title="账户设置"><span class="mha-ico">&#9881;</span><span class="mha-txt">设置</span></button>
          </div>
        </div>
        <div class="section-title" style="margin-top:14px;">&#127873; 全平台通用资产</div>
        <div class="stat-row assets">
          <div class="stat-box"><div class="num">${user.monthlyTickets || 0}</div><div class="label">月票</div></div>
          <div class="stat-box"><div class="num">${user.championCards || 0}</div><div class="label">冠军卡</div></div>
          <div class="stat-box"><div class="num">${(user.invitations || []).filter(x => x && !x.used).length}</div><div class="label">邀请函</div></div>
        </div>
        <div class="mine-note">全平台通用 · 任意门店可核销 · 累计积分 <b>${(user.stats && user.stats.points) || 0}</b></div>
        <div class="section-title" style="margin-top:14px;">&#127978; 门店资产（分店独立）</div>
        ${(() => {          const list = Array.isArray(user.storeAssetList) ? user.storeAssetList : [];
          if (!list.length) return `<div class="list-item" style="color:var(--color-text-dim);text-align:center;font-size:13px;">暂无门店</div>`;
          const cur = getCurrentStoreId();
          const s = list.find(x => x.storeId === cur) || list[0];
          const multi = list.length > 1;
          return `
            <div class="list-item store-row">
              <div class="store-row-main">
                <div class="store-row-name">
                  <span class="store-ico">&#127978;</span>
                  <span class="store-nm">${escapeHtml(storeDisplayName(s.storeName || s.storeId))}</span>
                  ${s.isMain ? '<span class="store-badge">主店</span>' : ''}
                </div>
                <div class="store-row-sub">余额 <b class="store-bal">¥${(Number(s.balance) || 0).toLocaleString()}</b> · 门票 <b>${s.ticket || 0}</b> 张</div>
              </div>
              ${multi ? `<button class="btn btn-sm store-switch-btn" onclick="PlayerApp.showStorePicker()">切换门店（${list.length}）</button>` : ''}
            </div>
            <div style="font-size:12px;color:var(--color-text-dim);margin-top:6px;line-height:1.7;">
              ${multi
                ? '余额与门票按门店独立 · 点「切换门店」查看其他门店'
                : '余额与门票按门店独立'}
            </div>`;
        })()}
        ${mineScoresHtml()}
        <div class="stat-row" style="margin-top:8px;">
          <div class="stat-box"><div class="num">${lPart}</div><div class="label">总参赛</div></div>
          <div class="stat-box"><div class="num">${lCash}</div><div class="label">总进圈</div></div>
          <div class="stat-box"><div class="num">${lWin}</div><div class="label">总冠军</div></div>
          <div class="stat-box"><div class="num">${lPts}</div><div class="label">总积分</div></div>
        </div>
        ${hasSeasonScope ? `
        <div class="stat-row" style="margin-top:8px;">
          <div class="stat-box"><div class="num">${sPart}</div><div class="label">本赛季参赛</div></div>
          <div class="stat-box"><div class="num">${sCash}</div><div class="label">本赛季进圈</div></div>
          <div class="stat-box"><div class="num">${sWin}</div><div class="label">本赛季冠军</div></div>
          <div class="stat-box"><div class="num">${sPts}</div><div class="label">本赛季积分</div></div>
        </div>
        <div style="font-size:12px;color:var(--color-text-dim);margin-top:8px;line-height:1.8;">
          上排<b>总计</b> · 下排<b>本赛季</b>（${escapeHtml(seasonScope)}）
        </div>` : `
        <div style="font-size:12px;color:var(--color-text-dim);margin-top:8px;line-height:1.8;">
          上排为<b>总计</b>（全部累计）
        </div>`}
        ${tier
          ? `<div class="tier-progress">
               <div class="tier-progress-label">${seasonName ? '本赛季（' + escapeHtml(seasonName) + '）' + (seasonPoints == null ? '' : seasonPoints + ' 分') + ' · ' : ''}${tier.nextTierName ? '距「' + tier.nextTierName + '」还差 <b>' + (tier.nextTierMin - tier.points).toLocaleString() + '</b> 分' : '已是最高段位'}</div>
               <div class="tier-progress-bar"><div style="width:${tier.progressToNext}%"></div></div>
             </div>`
          : ''}
        ${window.__rechargeOn ? '<button class="btn btn-gold btn-block" style="margin-top:14px;" onclick="PlayerApp.showRechargeModal()">&#128176; 余额充值（微信 / 支付宝）</button>' : ''}
        <button class="btn btn-gold btn-block" style="margin-top:14px;" onclick="PlayerApp.showExchangeModal()">&#127915; 余额兑换门票</button>
        <button class="btn btn-block" style="margin-top:8px;" onclick="PlayerApp.switchTab('history')">&#128202; 我的历史成绩</button>
      </div>`;

    const invites = (user.invitations || []).slice().sort((a, b) => (a.used === b.used ? 0 : (a.used ? 1 : -1)));
    const invUnused = invites.filter(x => !x.used).length;
    const invHasItems = invites.length > 0;
    // 邀请函可折叠（与「我的流水」同一交互）：邀请函多时不再长期占满一屏
    const invCollapsed = localStorage.getItem('poker_mine_inv_collapsed') !== '0'; // 默认折叠
    html += `
      <div class="section-title"${invHasItems ? ' style="cursor:pointer;" onclick="PlayerApp.toggleMyInvitations()"' : ''}>
        &#128233; 我的邀请函${invHasItems ? `（未使用 ${invUnused}/${invites.length}）` : ''}${invHasItems ? ` <span style="font-size:12px;color:var(--color-text-dim);">${invCollapsed ? '▸ 展开' : '▾ 收起'}</span>` : ''}
      </div>`;
    if (!invHasItems) {
      // 无邀请函时无内容可折叠，说明常显（否则只剩一个空标题）
      html += `<div class="list-item" style="color:var(--color-text-dim);text-align:center;font-size:13px;">暂无邀请函 · 由管理员发放，报名邀请赛时使用</div>`;
    } else {
      html += `<div id="mineInvWrap" style="${invCollapsed ? 'display:none;' : ''}">`;
      for (const inv of invites) {
        const usedTag = inv.used
          ? '<span class="tag" style="color:#e74c3c;border-color:rgba(231,76,60,.4);">已使用</span>'
          : '<span class="tag" style="color:#2ecc71;border-color:rgba(46,204,113,.4);">未使用</span>';
        html += `
          <div class="list-item" style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
            <div>
              <div class="list-item-title" style="font-size:14px;">${escapeHtml(inv.tname || '邀请赛')} ${usedTag}</div>
              <div class="list-item-sub" style="font-size:11px;">邀请码 <code style="background:rgba(201,162,75,.15);padding:1px 6px;border-radius:4px;">${escapeHtml(inv.code || '')}</code>${inv.note ? ' · ' + escapeHtml(inv.note) : ''}</div>
            </div>
            ${!inv.used ? `<button class="btn btn-sm" onclick="PlayerApp.copyInvite('${escapeHtml(inv.code || '')}')">复制</button>` : ''}
          </div>`;
      }
      html += `<div style="font-size:11px;color:var(--color-text-dim);padding:0 4px 6px;">邀请函报名邀请赛成功后自动作废（比赛设置需门票的会同时扣除门票）；开赛前退赛将自动返还邀请函与门票。</div>`;
      html += `</div>`;
    }

    // 我的比赛
    html += `<div class="section-title">&#127942; 我的比赛</div>`;
    if (myTournaments.length === 0) {
      html += `<div class="list-item" style="color:var(--color-text-dim);text-align:center;font-size:13px;">还没有报名任何比赛，去「赛事」页看看吧</div>`;
    } else {
      for (const t of myTournaments) {
        const p = getMyPlayer(t);
        html += `
          <div class="list-item list-item--tap" onclick="PlayerApp.showTournamentDetail('${t.id}')" title="查看比赛详情">
            <div class="list-item-head">
              <span class="list-item-title">${escapeHtml(t.name)}</span>
              ${statusBadge(t)}
            </div>
            <div class="list-item-sub">
              第${p.tableNo}桌 ${p.seatNo}号座 · ${p.status === 'eliminated' ? '已淘汰' : p.status === 'playing' ? '在赛' : '已报名'}
              ${t.startTime ? ` · 🕐 ${new Date(t.startTime).toLocaleString('zh-CN')} 开赛` : ''}
              ${p.rebuyCount ? ` · Rebuy×${p.rebuyCount}` : ''}${p.addonCount ? ` · Addon×${p.addonCount}` : ''}
            </div>
            <div class="list-item-more">查看详情 ›</div>
          </div>`;
      }
    }

    // 我的流水
    const txCollapsed = localStorage.getItem('poker_mine_tx_collapsed') !== '0'; // 默认折叠
    html += `
      <div class="section-title" style="cursor:pointer;" onclick="PlayerApp.toggleMyTransactions()">
        &#128179; 我的流水 <span style="font-size:12px;color:var(--color-text-dim);">${txCollapsed ? '▸ 展开' : '▾ 收起'}</span>
      </div>
      <div id="mineTxWrap" style="${txCollapsed ? 'display:none;' : ''}">`;
    if (txs.length === 0) {
      html += `<div class="list-item" style="color:var(--color-text-dim);text-align:center;font-size:13px;">暂无流水记录</div>`;
    } else {
      for (const tx of txs) {
        // 流水变动显示：按资产类别区分（门票/月票/冠军卡/积分/金额），不再一律当作「门票」
        const t = String(tx.type || '');
        const n = tx.ticketCount || 0;
        const sign = n > 0 ? '+' : '';
        const kindCls = tx => `tx-amount ${n > 0 ? 'plus' : 'minus'}`;
        let amountHtml;
        if (t === 'ticket_exchange') {
          amountHtml = `<span class="tx-amount minus">-¥${Math.abs(tx.amount || 0)}</span><span class="tx-amount ticket" style="margin-left:6px;">+${tx.ticketCount || 0} 张</span>`;
        } else if (t.startsWith('monthly')) {
          amountHtml = n !== 0 ? `<span class="tx-amount ticket" style="color:var(--color-blue);">🗓 ${sign}${n} 张月票</span>` : '<span class="tx-amount">--</span>';
        } else if (t.startsWith('champion')) {
          amountHtml = n !== 0 ? `<span class="tx-amount ticket" style="color:var(--color-gold);">🏆 ${sign}${n} 张冠军卡</span>` : '<span class="tx-amount">--</span>';
        } else if (t === 'points_award') {
          amountHtml = (tx.points || 0) > 0 ? `<span class="tx-amount ticket" style="color:#cf9bee;">⭐ +${tx.points} 积分</span>` : '<span class="tx-amount">--</span>';
        } else if (t.startsWith('invitation')) {
          amountHtml = '<span class="tx-amount ticket" style="color:var(--color-text-dim);">📩 邀请函</span>';
        } else if (n !== 0) {
          amountHtml = `<span class="${kindCls()}">${sign}${n} 张</span>`;
        } else if (tx.amount > 0) {
          amountHtml = `<span class="tx-amount plus">+¥${tx.amount}</span>`;
        } else if (tx.amount < 0) {
          amountHtml = `<span class="tx-amount minus">-¥${Math.abs(tx.amount)}</span>`;
        } else {
          amountHtml = `<span class="tx-amount">--</span>`;
        }
        html += `
          <div class="list-item">
            <div class="list-item-head">
              <span class="list-item-title">${escapeHtml(txTypeMap[tx.type] || tx.type)}</span>
              ${amountHtml}
            </div>
            ${tx.desc ? `<div class="list-item-sub">${escapeHtml(tx.desc)}</div>` : ''}
            <div class="list-item-sub" style="margin-top:2px;">${fmtDateTime(tx.createdAt)}</div>
          </div>`;
      }
    }
    html += `</div>`;

    html += `
      <div class="mine-foot">
        <div style="font-size:11px;color:var(--color-text-dim);">版本 ${escapeHtml(String((typeof window !== 'undefined' && window.__POKER_BUILD__) || '').slice(-6) || '-')}</div>
      </div>`;

    el.innerHTML = html;
  }

  // 我的页面可折叠区块（流水 / 邀请函共用）：折叠状态按区块 key 存 localStorage，刷新后保持
  function toggleMineSection(storageKey, wrapId) {
    const wrap = document.getElementById(wrapId);
    if (!wrap) return;
    const collapsed = wrap.style.display === 'none';
    wrap.style.display = collapsed ? '' : 'none';
    localStorage.setItem(storageKey, collapsed ? '0' : '1');
    // 刷新标题箭头
    const title = wrap.previousElementSibling;
    if (title) {
      const arrow = title.querySelector('span');
      if (arrow) arrow.textContent = collapsed ? '▾ 收起' : '▸ 展开';
    }
  }

  function toggleMyTransactions() {
    toggleMineSection('poker_mine_tx_collapsed', 'mineTxWrap');
  }

  function toggleMyInvitations() {
    toggleMineSection('poker_mine_inv_collapsed', 'mineInvWrap');
  }

  // 修改登录密码 =======
  function showChangePasswordModal() {
    showModal('修改密码', `
      <div class="form-group">
        <label class="form-label">当前密码</label>
        <div class="pw-wrap"><input class="input" type="password" id="cp_old" placeholder="输入当前密码" autocomplete="current-password"><button type="button" class="pw-eye" onclick="PlayerApp.togglePw('cp_old', this)" title="显示/隐藏">&#128065;</button></div>
      </div>
      <div class="form-group">
        <label class="form-label">新密码（至少 6 位）</label>
        <div class="pw-wrap"><input class="input" type="password" id="cp_new" placeholder="输入新密码" autocomplete="new-password"><button type="button" class="pw-eye" onclick="PlayerApp.togglePw('cp_new', this)" title="显示/隐藏">&#128065;</button></div>
      </div>
      <div class="form-group">
        <label class="form-label">确认新密码</label>
        <div class="pw-wrap"><input class="input" type="password" id="cp_confirm" placeholder="再次输入新密码" autocomplete="new-password"><button type="button" class="pw-eye" onclick="PlayerApp.togglePw('cp_confirm', this)" title="显示/隐藏">&#128065;</button></div>
      </div>
    `, `
      <button class="btn" onclick="PlayerApp.closeModal()">取消</button>
      <button class="btn btn-primary" onclick="PlayerApp.submitChangePassword()">确认修改</button>
    `);
  }

  async function submitChangePassword() {
    const oldPwd = document.getElementById('cp_old').value;
    const newPwd = document.getElementById('cp_new').value;
    const confirm = document.getElementById('cp_confirm').value;
    if (!oldPwd) return toast('请输入当前密码', 'error');
    if (newPwd.length < 6) return toast('新密码至少 6 位', 'error');
    if (newPwd !== confirm) return toast('两次输入的新密码不一致', 'error');
    if (newPwd === oldPwd) return toast('新密码不能与当前密码相同', 'error');
    try {
      await api('/api/change-password', { method: 'POST', body: JSON.stringify({ token, oldPassword: oldPwd, newPassword: newPwd }) });
      closeModal();
      toast('密码修改成功，请重新登录', 'success');
      doLogout();
    } catch (e) {
      toast(e.message || '修改失败', 'error');
    }
  }

  // 账户设置：把「邮箱 / 手机号 / 邮箱通知 / 修改密码 / 退出登录」收进一个入口，
  // 「我的」页只留概览 + 一个设置按钮，整体更简洁大气（功能一件不少，只是分组收纳）。
  function showAccountSettingsModal() {
    if (!user) return toast('请先登录', 'error');
    const u = user;
    const bindState = (v, verified) => v
      ? (verified ? { t: '已验证', c: 'ok' } : { t: '未验证', c: 'warn' })
      : { t: '未绑定', c: 'off' };
    const es = bindState(u.email, u.emailVerified);
    const ps = bindState(u.phone, u.phoneVerified);
    const en = u.emailNotify || {};
    const notifyOn = !!(en.balanceConsume || (en.subscribeFreq && en.subscribeFreq !== 'none'));
    const row = (ico, name, sub, state, action, cls) => `
      <div class="set-row ${cls || ''}" onclick="PlayerApp.setGo('${action}')">
        <span class="set-ico">${ico}</span>
        <div class="set-main">
          <div class="set-name">${escapeHtml(name)}</div>
          <div class="set-sub">${sub}</div>
        </div>
        ${state ? `<span class="set-state ${state.c}">${state.t}</span>` : ''}
        <span class="set-arrow">&rsaquo;</span>
      </div>`;
    showModal('账户设置', `
      <div class="set-list">
        ${row('&#9998;', '编辑资料', '昵称 · 头像（保存后立即生效）', null, 'showEditProfileModal')}
        ${row('&#128231;', '邮箱', u.email ? escapeHtml(u.email) : '用于验证码登录、找回密码与邮件通知', es, 'showBindEmailModal')}
        ${row('&#128241;', '手机号', u.phone ? escapeHtml(u.phone) : '用于手机验证码登录与重要短信通知', ps, 'showBindPhoneModal')}
        ${row('&#128276;', '邮箱通知设置', '余额消费提醒 · 订阅周报 / 月报摘要', { t: notifyOn ? '已开启' : '未开启', c: notifyOn ? 'ok' : 'off' }, 'showEmailSettingsModal')}
        ${row('&#128273;', '修改密码', '建议定期更换，保障账号安全', null, 'showChangePasswordModal')}
        ${row('&#9211;', '退出登录', '退出后需重新登录才能查看资产与报名', null, 'doLogout', 'danger')}
      </div>
    `, `<button class="btn" onclick="PlayerApp.closeModal()">关闭</button>`);
  }
  // 设置弹窗内的跳转：先关当前弹窗再打开目标弹窗（两个弹窗共用一个容器，不能嵌套）
  function setGo(fn) {
    closeModal();
    if (typeof PlayerApp[fn] === 'function') PlayerApp[fn]();
  }

  function showEmailSettingsModal() {
    if (!user) return toast('请先登录', 'error');
    if (!user.emailVerified) return toast('当前账号未绑定已验证邮箱，暂不支持邮件通知', 'warning');
    const en = user.emailNotify || { balanceConsume: false, subscribeFreq: 'none' };
    showModal('邮箱通知设置', `
      <div class="form-group">
        <label class="form-label">邮箱</label>
        <div style="padding:8px 10px;background:var(--color-bg-soft);border-radius:8px;color:var(--color-text);">${escapeHtml(user.email || '')} <span style="color:#2ecc71;">✓ 已验证</span></div>
      </div>
      <div class="form-group checkbox-row">
        <label class="switch-label">
          <input type="checkbox" id="es_balance" ${en.balanceConsume ? 'checked' : ''}>
          <span>余额消费时发送邮件通知</span>
        </label>
      </div>
      <div class="form-group">
        <label class="form-label">订阅账户摘要</label>
        <select class="input" id="es_freq">
          <option value="none" ${en.subscribeFreq === 'none' ? 'selected' : ''}>不订阅</option>
          <option value="weekly" ${en.subscribeFreq === 'weekly' ? 'selected' : ''}>每周一封</option>
          <option value="monthly" ${en.subscribeFreq === 'monthly' ? 'selected' : ''}>每月一封</option>
        </select>
      </div>
      <p class="auth-sub" style="margin-top:4px;">订阅后系统将按所选频率自动发送账户余额、门票与近期流水摘要到您的邮箱。</p>
    `, `
      <button class="btn" onclick="PlayerApp.closeModal()">取消</button>
      <button class="btn btn-primary" onclick="PlayerApp.submitEmailSettings()">保存</button>
    `);
  }

  async function submitEmailSettings() {
    const balanceConsume = document.getElementById('es_balance').checked;
    const subscribeFreq = document.getElementById('es_freq').value;
    try {
      const data = await api('/api/update-email-settings', { method: 'POST', body: JSON.stringify({ token, balanceConsume, subscribeFreq }) });
      user = data.user;
      closeModal();
      toast('邮箱通知设置已保存', 'success');
    } catch (e) {
      toast(e.message || '保存失败', 'error');
    }
  }

  // 余额充值（框架版：模拟支付流程；对接微信/支付宝后切换为真实收银台） =======
  let rechargeOrdersCache = [];
async function showRechargeModal() {
if (!window.__rechargeOn) return toast('充值功能未开启', 'warning');
try { await getTicketPrice(); } catch (e) { /* 门店列表拉取失败不阻塞充值 */ }
showModal('余额充值', `
      ${storeSelectHtml('rc_store', '充值到门店')}
      <div class="form-group">
        <label class="form-label">充值金额（¥）</label>
        <input class="input input-lg" id="rc_amount" type="number" min="1" step="0.01" placeholder="例如 100" autocomplete="off">
        <div class="field-tip">单笔限额以后台「充值/支付」设置为准；到账后立即计入账户余额。</div>
      </div>
      <div class="form-group">
        <label class="form-label">支付方式</label>
        <div class="pay-options" onchange="PlayerApp.syncPaySelection(this)">
          <label class="pay-option selected">
            <input type="radio" name="rc_channel" value="wechat" checked class="sr-only-radio">
            <span class="radio"></span>
            <span class="pay-main"><span class="pay-name">&#128153; 微信支付</span><span class="pay-desc">扫码 / 微信内直接支付，实时到账</span></span>
          </label>
          <label class="pay-option">
            <input type="radio" name="rc_channel" value="alipay" class="sr-only-radio">
            <span class="radio"></span>
            <span class="pay-main"><span class="pay-name">&#128309; 支付宝</span><span class="pay-desc">跳转支付宝收银台完成支付</span></span>
          </label>
        </div>
        <div class="field-tip">当前为模拟支付流程（下单 → 模拟支付成功 → 到账）；对接微信/支付宝接口后此处自动变为真实收银台。</div>
      </div>
      <div id="rc_orders"></div>`,
      `<button class="btn" onclick="PlayerApp.closeModal()">取消</button>
       <button class="btn btn-gold" onclick="PlayerApp.submitRecharge()">创建充值订单</button>`);
    loadMyRechargeOrders();
  }
  async function loadMyRechargeOrders() {
    try {
      const d = await api('/api/recharge/orders?token=' + encodeURIComponent(token));
      rechargeOrdersCache = d.orders || [];
      const box = document.getElementById('rc_orders');
      if (!box) return;
      if (!rechargeOrdersCache.length) { box.innerHTML = ''; return; }
      box.innerHTML = '<div class="form-label" style="margin-top:14px;">最近充值订单</div>' + rechargeOrdersCache.slice(0, 8).map(o =>
        '<div class="m-order">'
        + '<div class="m-order-main"><code>' + escapeHtml(o.id) + '</code>'
        + '<span class="m-order-amt">¥' + o.amount + '</span>'
        + '<span class="m-order-ch">' + (o.channel === 'wechat' ? '微信' : '支付宝') + '</span></div>'
        + '<div class="m-order-act">'
        + (o.status === 'pending'
          ? '<button class="btn btn-sm btn-gold" onclick="PlayerApp.mockPayRecharge(\'' + o.id + '\')">模拟支付</button>'
          + '<button class="btn btn-sm" onclick="PlayerApp.cancelRecharge(\'' + o.id + '\')">取消</button>'
          : '<span class="m-order-st ' + (o.status === 'paid' ? 'ok' : 'off') + '">' + (o.status === 'paid' ? '已到账' : '已取消') + '</span>')
        + '</div></div>').join('');
    } catch (e) { /* 静默 */ }
  }
  async function submitRecharge() {
    const amount = parseFloat((document.getElementById('rc_amount') || {}).value);
    if (!(amount >= 1)) return toast('请输入正确的充值金额', 'warning');
    const ch = (document.querySelector('input[name="rc_channel"]:checked') || {}).value || 'wechat';
    const storeId = readStoreSelect('rc_store');
    try {
      const d = await api('/api/recharge/create', { method: 'POST', body: JSON.stringify({ token, amount, channel: ch, storeId }) });
      if (storeId) setCurrentStore(storeId); // 充值归属门店＝当前门店，避免「充了 A 店却在 B 店看余额」
      toast('订单已创建：¥' + d.order.amount, 'success');
      const amtEl = document.getElementById('rc_amount'); if (amtEl) amtEl.value = '';
      loadMyRechargeOrders();
    } catch (e) { toast(e.message || '下单失败', 'error'); }
  }
  async function mockPayRecharge(orderId) {
    try {
      const d = await api('/api/recharge/mock-confirm', { method: 'POST', body: JSON.stringify({ token, orderId }) });
      closeModal();
      if (d.user) { user = d.user; }
      toast('充值成功，已到账 ¥' + (d.order ? d.order.amount : ''), 'success');
      renderMine();
    } catch (e) { toast(e.message || '支付失败', 'error'); }
  }
  async function cancelRecharge(orderId) {
    try {
      await api('/api/recharge/cancel', { method: 'POST', body: JSON.stringify({ token, orderId }) });
      toast('订单已取消');
      loadMyRechargeOrders();
    } catch (e) { toast(e.message || '取消失败', 'error'); }
  }

  // 余额兑换门票（票制：自助兑换） =======

  // 服务器广播的最近一次门票价格（0 = 未获取）
  let cachedTicketPrice = 0;
  // 服务器广播的俱乐部名称
  let cachedClubName = '';
  // 自定义 Logo（dataURL 图片 或 emoji/短文本）与选手风采开关
  let cachedLogo = '';
  let cachedShowcaseEnabled = false;
  // 门店列表缓存（多门店：充值 / 兑换时选择归属门店）
  let cachedStores = [];

  // ── 当前门店（选手端门店切换）──
  // 规范要求：切换门店必须重新请求服务端（禁止用旧缓存展示别店资产），因此切店只改
  // 「当前门店」这一个键并触发 renderMine() 重新拉 /api/me，不在此处做任何资产本地运算。
  const PLAYER_STORE_KEY = 'poker_player_store';
  let currentStoreId = '';
  function storesForPicker() {
    // 「全部门店」优先取自 /api/me 的 storeAssetList（服务端已按启用门店补齐，含 0 资产门店）；
    // 未登录/尚未拿到 me 时退回 /api/config 的公开门店列表。
    const fromMe = (user && Array.isArray(user.storeAssetList)) ? user.storeAssetList : [];
    if (fromMe.length) return fromMe.map(s => ({ id: s.storeId, name: s.storeName || s.storeId, isMain: !!s.isMain }));
    return (Array.isArray(cachedStores) ? cachedStores : []).map(s => ({ id: s.id, name: s.name, isMain: !!s.isMain }));
  }
  function storeAssetOf(storeId) {
    const list = (user && Array.isArray(user.storeAssetList)) ? user.storeAssetList : [];
    return list.find(s => s.storeId === storeId) || null;
  }
  // 解析当前门店：localStorage 记忆 → 主店 → 第一个门店
  function resolveCurrentStore() {
    const pick = storesForPicker();
    if (!pick.length) return '';
    let saved = '';
    try { saved = localStorage.getItem(PLAYER_STORE_KEY) || ''; } catch (e) { /* 存储不可用则忽略 */ }
    if (saved && pick.some(s => s.id === saved)) return saved;
    const main = pick.find(s => s.isMain);
    return (main || pick[0]).id;
  }
  function getCurrentStoreId() {
    const id = currentStoreId || resolveCurrentStore();
    currentStoreId = id;
    return id;
  }
  function setCurrentStore(storeId) {
    const pick = storesForPicker();
    if (!pick.some(s => s.id === storeId)) return;
    currentStoreId = storeId;
    try { localStorage.setItem(PLAYER_STORE_KEY, storeId); } catch (e) { /* 忽略 */ }
  }
  // 切换当前门店：持久化 + 重新拉取服务端资产（绝不复用旧缓存）
  async function onStoreSwitch(storeId) {
    setCurrentStore(storeId);
    await renderMine();
    const s = storeAssetOf(storeId);
    toast('已切换到「' + ((s && s.storeName) || storeNameOf(storeId)) + '」', 'success');
  }
  function storeNameOf(storeId) {
    const pick = storesForPicker();
    const hit = pick.find(s => s.id === storeId);
    return (hit && hit.name) || storeId || '';
  }
  // 门店展示名：主店名称本身通常已带「（总店）」后缀（建店时自动拼接），
  // 若再叠加一个「总店」标就会出现「三角咀算力实验室（总店） 总店」这种重复；
  // 这里剥掉末尾的「（总店）」/「(总店)」，由独立的「总店」小块承担该信息
  // （顺带缩短名称，长店名不再挤压/换行）。与小程序 storeDisplayName 同规则。
  function storeDisplayName(name) {
    const s = String(name || '').trim();
    const stripped = s.replace(/[（(]\s*[总主]店\s*[)）]\s*$/, '').trim();
    return stripped || s;
  }
  // 门店选择弹层：门店再多也不撑页面（默认只展示当前门店，需要时再展开全部门店）
  function showStorePicker() {
    if (!user) return toast('请先登录', 'error');
    const list = (Array.isArray(user.storeAssetList) ? user.storeAssetList : []).slice().sort((a, b) => (b.isMain ? 1 : 0) - (a.isMain ? 1 : 0));
    if (list.length <= 1) return toast('当前只有一家门店，无需切换', 'warning');
    const cur = getCurrentStoreId();
    const rows = list.map(s => `
      <div class="list-item store-row${s.storeId === cur ? ' cur' : ''}" style="cursor:pointer;"
           onclick="PlayerApp.pickStore('${escapeHtml(s.storeId)}')">
        <div class="store-row-main">
          <div class="store-row-name">
            <span class="store-ico">&#127978;</span>
            <span class="store-nm">${escapeHtml(storeDisplayName(s.storeName || s.storeId))}</span>
            ${s.isMain ? '<span class="store-badge">主店</span>' : ''}
            ${s.storeId === cur ? '<span class="store-badge cur">当前</span>' : ''}
          </div>
          <div class="store-row-sub">余额 <b class="store-bal">¥${(Number(s.balance) || 0).toLocaleString()}</b> · 门票 <b>${s.ticket || 0}</b> 张</div>
        </div>
      </div>`).join('');
    showModal('切换门店', `
      <div style="font-size:12px;color:var(--color-text-dim);margin-bottom:10px;line-height:1.7;">
        余额与门票按门店独立 · 通用票全平台可用
      </div>
      <div style="max-height:52vh;overflow-y:auto;display:flex;flex-direction:column;gap:6px;">${rows}</div>
    `, `<button class="btn" onclick="PlayerApp.closeModal()">关闭</button>`);
  }
  async function pickStore(storeId) {
    closeModal();
    if (storeId === getCurrentStoreId()) return;
    setCurrentStore(storeId);
    await renderMine();
    toast('已切换到「' + storeNameOf(storeId) + '」', 'success');
  }

  // 读取门票价格（服务器 config，失败兜底默认值）；顺带缓存门店列表
  async function getTicketPrice() {
    try {
      const data = await api('/api/config');
      cachedTicketPrice = Number(data.ticketPrice) || 100;
      if (data.clubName) cachedClubName = data.clubName;
      if (Array.isArray(data.stores)) cachedStores = data.stores;
      applyBranding(data);
    } catch (e) { /* 拉取失败时用缓存或默认值 */ }
    return cachedTicketPrice || 100;
  }

  // 门店下拉（充值用）：多门店时展示，默认选中「当前门店」；单店部署返回空串（无感）
  function storeSelectHtml(selectId, labelText) {
    const pick = storesForPicker();
    if (!pick.length || pick.length <= 1) return '';
    const cur = getCurrentStoreId();
    const opts = pick.map(s => `<option value="${escapeHtml(s.id)}"${s.id === cur ? ' selected' : ''}>${escapeHtml(s.name)}</option>`).join('');
    return `<div class="form-group">
        <label class="form-label">${escapeHtml(labelText || '选择门店')}</label>
        <select class="input" id="${selectId}">${opts}</select>
        <div class="field-tip">余额与门票按门店独立 · 通用票全平台可用</div>
      </div>`;
  }
  function readStoreSelect(selectId) {
    const el = document.getElementById(selectId);
    if (el && el.value) return el.value;
    return getCurrentStoreId();
  }
  // 取「某赛事举办门店」的当前门票数（多门店：报名 / Rebuy / Addon 均消耗举办门店门票）
  function storeTicketOf(t) {
    const sid = t && t.storeId;
    if (!sid) {
      const s0 = storeAssetOf(getCurrentStoreId());
      return s0 ? (Number(s0.ticket) || 0) : 0;
    }
    const s = storeAssetOf(sid);
    return s ? (Number(s.ticket) || 0) : 0;
  }

  // 应用俱乐部名称到页面顶部与标题（选手端/大屏端统一来源：服务器 config）
  function applyClubName(name) {
    const el = document.getElementById('pClubName');
    if (el && name) el.textContent = name;
    const el2 = document.getElementById('pLoginClubName');
    if (el2 && name) el2.textContent = name;
    if (name) document.title = '选手中心 - ' + name;
  }

  // 应用自定义 Logo（顶栏品牌位 + 登录/注册品牌徽标）
  function applyLogo(logo) {
    cachedLogo = logo || '';
    if (!cachedLogo) return; // 未配置时保留各视图原有默认图标
    const targets = ['pBrandLogo', 'pLoginLogo', 'pRegLogo'];
    targets.forEach(id => {
      const el = document.getElementById(id);
      if (!el) return;
      if (/^data:image\//.test(cachedLogo)) {
        // contain：完整展示 Logo（不裁切），容器已有固定尺寸与圆角
        el.innerHTML = `<img src="${cachedLogo}" alt="logo" style="width:100%;height:100%;object-fit:contain;border-radius:inherit;">`;
      } else {
        el.textContent = cachedLogo;
      }
    });
  }

  // 应用品牌与功能入口（Logo + 风采导航显隐）
  function applyBranding(cfg) {
    if (!cfg || typeof cfg !== 'object') return;
    if (cfg.logo !== undefined) applyLogo(cfg.logo);
    if (typeof cfg.showcaseEnabled === 'boolean') cachedShowcaseEnabled = cfg.showcaseEnabled;
    const tab = document.getElementById('tabShowcase');
    if (tab) tab.style.display = cachedShowcaseEnabled ? '' : 'none';
    // 若当前正停在被关闭的风采页 → 回到赛事页
    if (!cachedShowcaseEnabled && currentTab === 'showcase') navToApp('events');
  }

  // 初始化时拉取一次俱乐部品牌信息（与服务器对齐；失败时保持页面默认文案）
  async function loadClubName() {
    try {
      const data = await api('/api/config');
      if (data.clubName) {
        cachedClubName = data.clubName;
        applyClubName(data.clubName);
      }
      applyBranding(data);
    } catch (e) { /* 保持默认 */ }
  }

  // 管理端改价广播到达：若兑换弹窗正打开则重新渲染（新价格立即生效）
  function refreshOpenExchangeModal(config) {
    const container = document.getElementById('modalContainer');
    const titleEl = container ? container.querySelector('.modal-header h2') : null;
    if (!titleEl || titleEl.textContent !== '余额兑换门票') return;
    showExchangeModal();
  }

  async function showExchangeModal() {
    if (!user) return toast('请先登录', 'error');
    const price = await getTicketPrice();
    // 门店来源＝全部门店（storeAssetList 已含 0 资产门店）——新注册用户也能选门店，
    // 不再只列「有资产的门店」（那样会出现「没有门店可选」的错觉）。
    const list = Array.isArray(user.storeAssetList) ? user.storeAssetList : [];
    const curId = getCurrentStoreId();
    const defStore = list.find(s => s.storeId === curId && (Number(s.balance) || 0) >= price)
      || list.find(s => (Number(s.balance) || 0) >= price)
      || list.find(s => s.storeId === curId)
      || list[0] || null;
    const curBalance = defStore ? (Number(defStore.balance) || 0) : 0;
    const curTicket = defStore ? (Number(defStore.ticket) || 0) : 0;
    const maxByBalance = Math.floor(curBalance / Math.max(1, price));
    const needStorePick = list.length > 1;
    const storePickHtml = needStorePick ? `<div class="form-group">
        <label class="form-label">选择门店（扣该门店余额，得该门店门票）</label>
        <select class="input" id="exchangeStore" onchange="PlayerApp.onExchangeStoreChange(${price})">
          ${list.map(s => `<option value="${escapeHtml(s.storeId)}" data-balance="${Number(s.balance) || 0}" data-ticket="${Number(s.ticket) || 0}" ${defStore && s.storeId === defStore.storeId ? 'selected' : ''}>${escapeHtml(storeDisplayName(s.storeName || s.storeId))}${s.isMain ? ' · 主店' : ''}${s.storeId === curId ? ' · 当前' : ''}（余额 ¥${(Number(s.balance) || 0).toLocaleString()} · 门票 ${Number(s.ticket) || 0} 张）</option>`).join('')}
        </select>
        <div class="field-tip">门店余额与门票按门店独立核算，兑换后仅在本店消费。</div>
      </div>` : '';
    showModal('余额兑换门票', `
      ${storePickHtml}
      <div class="m-info" id="exchangeInfo">
        <div class="m-kv"><span class="k">门票价格</span><span class="v">¥${price} / 张</span></div>
        <div class="m-kv"><span class="k">当前门店余额</span><span class="v">¥${curBalance.toLocaleString()}</span></div>
        <div class="m-kv"><span class="k">最多可兑换</span><span class="v">${maxByBalance} 张</span></div>
        <div class="m-kv"><span class="k">当前门店门票</span><span class="v">${curTicket} 张</span></div>
        <div class="m-info-tip">报名 / Rebuy / Addon 均消耗门票</div>
      </div>
      <div class="form-group">
        <label class="form-label">兑换数量</label>
        <input class="input" type="number" id="exchangeCount" value="1" min="1" max="${Math.max(0, maxByBalance)}">
        <div class="bulk-hint" style="margin-top:6px;" id="exchangeHint">本次将扣减余额 ¥${price}</div>
      </div>
    `, `
      <button class="btn" onclick="PlayerApp.closeModal()">取消</button>
      <button class="btn btn-gold" onclick="PlayerApp.confirmExchange(${price})" ${maxByBalance < 1 ? 'disabled style="opacity:.5;"' : ''}>确认兑换</button>
    `);
    const input = document.getElementById('exchangeCount');
    if (input) {
      const hint = document.getElementById('exchangeHint');
      input.addEventListener('input', () => {
        const n = Math.max(1, parseInt(input.value) || 1);
        hint.textContent = `本次将扣减余额 ¥${(n * price).toLocaleString()}，获得 ${n} 张门票`;
      });
    }
    if (maxByBalance < 1) {
      toast('所选门店余额不足以兑换门票，请先充值', 'warning');
    }
  }

  // 切换兑换门店：刷新可兑上限与说明
  function onExchangeStoreChange(price) {
    const sel = document.getElementById('exchangeStore');
    if (!sel) return;
    const opt = sel.options[sel.selectedIndex];
    const bal = Number((opt && opt.getAttribute('data-balance')) || 0);
    const tk = Number((opt && opt.getAttribute('data-ticket')) || 0);
    const maxN = Math.floor(bal / Math.max(1, price));
    const info = document.getElementById('exchangeInfo');
    if (info) info.innerHTML = `<div class="m-kv"><span class="k">门票价格</span><span class="v">¥${price} / 张</span></div>`
      + `<div class="m-kv"><span class="k">当前门店余额</span><span class="v">¥${bal.toLocaleString()}</span></div>`
      + `<div class="m-kv"><span class="k">最多可兑换</span><span class="v">${maxN} 张</span></div>`
      + `<div class="m-kv"><span class="k">当前门店门票</span><span class="v">${tk} 张</span></div>`
      + `<div class="m-info-tip">报名 / Rebuy / Addon 均消耗门票</div>`;
    const input = document.getElementById('exchangeCount');
    if (input) input.setAttribute('max', String(Math.max(0, maxN)));
    const hint = document.getElementById('exchangeHint');
    if (hint) hint.textContent = `本次将扣减余额 ¥${price}`;
  }

  async function confirmExchange(price) {
    const input = document.getElementById('exchangeCount');
    const count = Math.max(1, parseInt(input ? input.value : '1') || 1);
    const storeId = readStoreSelect('exchangeStore');
    closeModal();
    try {
      const data = await api('/api/exchange-ticket', { method: 'POST', body: JSON.stringify({ token, count, storeId }) });
      setCurrentStore(storeId); // 兑换后把「当前门店」同步为所选门店，后续报名 / 展示同口径
      user = data.user;
      toast(`兑换成功：获得 ${count} 张门票（扣减 ¥${(count * price).toLocaleString()}）`, 'success');
      renderMine();
    } catch (e) {
      toast(e.message, 'error');
    }
  }

  // 排行榜 =======

  // 头像安全校验：允许常见位图 dataURL（大小写不敏感）+ http(s) 地址；SVG 一律拒绝（防注入）
  function isSafeAvatarImg(avatar) {
    const s = String(avatar == null ? '' : avatar).trim();
    if (!s) return false;
    return /^data:image\/(?:png|jpe?g|gif|webp|bmp|x-icon|vnd\.microsoft\.icon);base64,[A-Za-z0-9+/=\s]+$/i.test(s)
      || /^https?:\/\/[^\s"'<>]+$/i.test(s);
  }

  // 头像：图片 / emoji / 昵称首字三态。
  // 用 .p-av 包裹并把首字放在 data-initial（CSS ::before），图片加载失败时 onerror 移除图片，
  // 自动回退为首字头像——不会再出现「破图」或空白圆圈。
  function avatarHtml(userLike, sizeClass = '') {
    const avatar = userLike && userLike.avatar;
    const name = String((userLike && (userLike.nickname || userLike.name)) || '?').trim() || '?';
    const initial = name.charAt(0);
    if (isSafeAvatarImg(avatar)) {
      return `<span class="p-av ${sizeClass}" data-initial="${escapeAttr(initial)}" title="${escapeAttr(name)}">`
        + `<img src="${avatar}" alt="" loading="lazy" onerror="this.remove()">`
        + `</span>`;
    }
    const isEmoji = !!(avatar && String(avatar).length <= 20);
    return `<span class="p-av ${isEmoji ? 'p-av-emoji' : ''} ${sizeClass}">${escapeHtml(isEmoji ? avatar : initial)}</span>`;
  }

  // 段位徽章
  function tierBadgeHtml(tier) {
    if (!tier) return '';
    const color = tier.tierColor || '#888';
    return `<span class="tier-badge" style="color:${color};border-color:${color};">${tier.tierIcon} ${tier.tierName}</span>`;
  }

  // 支付方式卡片：勾选态同步到外层 .pay-option（原为裸 radio 行，改为高级感卡片）
  function syncPaySelection(box) {
    if (!box) return;
    box.querySelectorAll('.pay-option').forEach(el => {
      const r = el.querySelector('input[type="radio"]');
      el.classList.toggle('selected', !!(r && r.checked));
    });
  }

  // ─── 分赛季积分排名：年份 → 赛季 两级选择（默认最新赛季） ───
  let rankSeasons = [];        // 赛季列表（来自 /api/config）
  let seasonCfgDefaultId = ''; // 服务器声明的默认展示赛季（全部归档时回退用）
  let rankSeason = null;       // 当前选中赛季 id；'__all__' = 终身累计
  let rankYear = 'all';        // 当前选中年份
  let rankScoreTypes = [];     // 自定义积分类型（来自 /api/config），用于「榜单切换」
  let rankBoard = 'points';    // 当前榜单 id：'points' | 自定义积分 id | winrate/cashes/participations
  let rankBoardMeta = null;    // 当前榜单元信息（名称/图标/单位），由 /api/rankings 回传
  let rankBoardsCache = null;  // 服务端下发的完整榜单清单（含维度榜）；为空时本地兜底
  // 人数多时分页渲染：先展示 30 条，「加载更多」每次 +30（避免一次插入上千 DOM 卡顿）
  let rankVisible = 30;
  const RANK_PAGE_SIZE = 30;

  // 维度榜（与服务端 RANK_METRIC_BOARDS 对齐）：只换排序口径与展示值，不改动任何数据
  const RANK_METRIC_BOARDS = [
    { id: 'winrate', name: '胜率', icon: '&#127919;', unit: '%', metric: true },
    { id: 'cashes', name: '进圈', icon: '&#128176;', unit: '次', metric: true },
    { id: 'participations', name: '参赛', icon: '&#127183;', unit: '场', metric: true },
  ];
  // 大师赛固定榜（内置，只统计大师赛场次；与服务端 MASTER_BOARD_ID 对齐）
  const MASTER_BOARD = { id: 'master', name: '大师赛', icon: '&#127906;', unit: '分', builtin: true, master: true, scope: 'master' };
  function isKnownBoard(id) {
    return id === 'points'
      || id === MASTER_BOARD.id
      || RANK_METRIC_BOARDS.some(b => b.id === id)
      || rankScoreTypes.some(t => t.id === id && !t.archived);
  }

  // 榜单列表：内置积分 → 大师赛固定榜 → 自定义积分（各自独立）→ 维度榜（胜率/进圈/参赛）
  function rankBoards() {
    if (rankBoardsCache && rankBoardsCache.length) return rankBoardsCache.filter(b => !b.archived);
    return [{ id: 'points', name: '积分', icon: '&#11088;', unit: '分', builtin: true }, MASTER_BOARD].concat(
      rankScoreTypes.filter(t => !t.archived).map(t => ({ id: t.id, name: t.name, icon: t.icon, unit: '分' })),
      RANK_METRIC_BOARDS);
  }
  function setRankBoard(id) {
    rankBoard = id || 'points';
    // 切榜 → 交回服务端按「该榜单自己的默认赛季」解析（每个榜单可设不同赛季）
    rankSeason = null;
    rankVisible = RANK_PAGE_SIZE;
    renderRanking();
  }

  // 榜单「加载更多」：只增加可见条数，不改变筛选条件（重新拉取同榜同赛季，保证数据最新）
  function rankLoadMore() {
    rankVisible += RANK_PAGE_SIZE;
    renderRanking();
  }

  function seasonYearOf(s) {
    const d = new Date(s && s.startAt);
    return isNaN(d.getTime()) ? '' : String(d.getFullYear());
  }
  // 最新赛季：非归档中 startAt 最大；全部归档时依次回退「服务器默认赛季 → 全列表 startAt 最大」
  // （与 server defaultDisplaySeasonId 口径一致：归档不产生「无默认」空档）；无任何赛季 → null
  function latestSeasonOf(list, defaultSeasonId) {
    const l = (list || []).slice().sort((a, b) => new Date(b.startAt) - new Date(a.startAt));
    return l.find(s => !s.archived)
      || (defaultSeasonId ? l.find(s => s.id === defaultSeasonId) : null)
      || l[0] || null;
  }
  // 榜单说明（切换器下方一行小字，说明当前榜单口径。维度榜与独立榜单各说各的）
  const BOARD_HINTS = {
    points: '按所选赛季累计积分排名',
    master: '仅统计「大师赛」场次的积分与战绩',
    winrate: '胜率 = 冠军场次 ÷ 参赛场次（全部赛事）',
    cashes: '按进入奖励圈的次数排名（全部赛事）',
    participations: '按赛季内参赛场次排名（全部赛事）',
  };
  function boardHintText(id, name) {
    if (BOARD_HINTS[id]) return BOARD_HINTS[id];
    return `「${name}」由赛事名次奖励发放 · 不影响段位`;
  }

  // 榜单下拉（内置积分 / 自定义积分 / 胜率·进圈·参赛）：每个榜单独立统计、各自分赛季
  function buildBoardSwitchHtml() {
    const boards = rankBoards();
    const cur = rankBoardMeta ? rankBoardMeta.name : '积分';
    if (boards.length <= 1) return '';
    const opts = boards.map(b =>
      `<option value="${escapeAttr(b.id)}"${b.id === rankBoard ? ' selected' : ''}>${escapeHtml(b.name)}榜</option>`).join('');
    return `<div class="p-filter-item"><span class="p-filter-k">榜单</span><select class="p-select p-select-lg" onchange="PlayerApp.setRankBoard(this.value)">${opts}</select></div>`;
  }

  function buildRankFilterHtml() {
    const years = Array.from(new Set(rankSeasons.map(seasonYearOf).filter(Boolean))).sort((a, b) => Number(b) - Number(a));
    let yearOpts = years.map(y => `<option value="${escapeAttr(y)}"${String(rankYear) === String(y) ? ' selected' : ''}>${escapeHtml(y)} 年</option>`).join('');
    yearOpts += `<option value="all"${rankYear === 'all' ? ' selected' : ''}>全部年份</option>`;
    let seasonOpts = '';
    if (rankYear === 'all') {
      seasonOpts = `<option value="__all__" selected>全部 · 终身累计</option>`;
    } else {
      rankSeasons.filter(s => seasonYearOf(s) === String(rankYear))
        .sort((a, b) => new Date(b.startAt) - new Date(a.startAt))
        .forEach(s => { seasonOpts += `<option value="${escapeAttr(s.id)}"${rankSeason === s.id ? ' selected' : ''}>${escapeHtml(s.name)}</option>`; });
    }
    return `<div class="p-filter rk-filter">
        ${buildBoardSwitchHtml()}
        <div class="p-filter-item"><span class="p-filter-k">年份</span><select class="p-select p-select-lg" onchange="PlayerApp.onRankYearChange(this.value)">${yearOpts}</select></div>
        <div class="p-filter-item"><span class="p-filter-k">赛季</span><select class="p-select p-select-lg" onchange="PlayerApp.onRankSeasonChange(this.value)">${seasonOpts}</select></div>
        <div class="p-filter-hint">${escapeHtml(boardHintText(rankBoard, rankBoardMeta ? rankBoardMeta.name : '积分'))}</div>
      </div>`;
  }
  function onRankYearChange(y) {
    rankYear = y;
    rankVisible = RANK_PAGE_SIZE;
    if (y === 'all') { rankSeason = '__all__'; }
    else {
      const l = rankSeasons.filter(s => seasonYearOf(s) === String(y)).sort((a, b) => new Date(b.startAt) - new Date(a.startAt));
      rankSeason = l.length ? l[0].id : '__all__';
    }
    renderRanking();
  }
  function onRankSeasonChange(v) { rankSeason = v; rankVisible = RANK_PAGE_SIZE; renderRanking(); }

  // ─── 我的战绩：赛季筛选状态（默认最新赛季，「全部年份」= 累计） ───
  let histSeasons = [];
  let histSeason = null;   // null = 未初始化；'__all__' = 全部累计
  let histYear = 'all';
  let histSeasonName = '';

  function buildHistFilterHtml() {
    const years = Array.from(new Set(histSeasons.map(seasonYearOf).filter(Boolean))).sort((a, b) => Number(b) - Number(a));
    let yearOpts = years.map(y => `<option value="${escapeAttr(y)}"${String(histYear) === String(y) ? ' selected' : ''}>${escapeHtml(y)} 年</option>`).join('');
    yearOpts += `<option value="all"${histYear === 'all' ? ' selected' : ''}>全部年份</option>`;
    let seasonOpts = '';
    if (histYear === 'all') {
      seasonOpts = `<option value="__all__" selected>全部 · 累计</option>`;
    } else {
      histSeasons.filter(s => seasonYearOf(s) === String(histYear))
        .sort((a, b) => new Date(b.startAt) - new Date(a.startAt))
        .forEach(s => { seasonOpts += `<option value="${escapeAttr(s.id)}"${histSeason === s.id ? ' selected' : ''}>${escapeHtml(s.name)}</option>`; });
    }
    return `<div class="p-filter">
        <div class="p-filter-item"><span class="p-filter-k">年份</span><select class="p-select" onchange="PlayerApp.onHistYearChange(this.value)">${yearOpts}</select></div>
        <div class="p-filter-item"><span class="p-filter-k">赛季</span><select class="p-select" onchange="PlayerApp.onHistSeasonChange(this.value)">${seasonOpts}</select></div>
        <div class="p-filter-hint">默认展示最新赛季 · 统计分「本赛季 / 累计」两个口径</div>
      </div>`;
  }
  function onHistYearChange(y) {
    histYear = y;
    if (y === 'all') { histSeason = '__all__'; }
    else {
      const l = histSeasons.filter(s => seasonYearOf(s) === String(y)).sort((a, b) => new Date(b.startAt) - new Date(a.startAt));
      histSeason = l.length ? l[0].id : '__all__';
    }
    renderHistory();
  }
  function onHistSeasonChange(v) { histSeason = v; renderHistory(); }

  async function renderRanking() {
    const el = document.getElementById('appBody');
    el.innerHTML = loadingHtml();
    try {
      // 赛季列表（每次进入刷新，保证赛季改动后同步）
      try {
        const cfg = await api('/api/config');
        rankSeasons = (cfg && cfg.seasons) || [];
        seasonCfgDefaultId = (cfg && cfg.defaultSeasonId) || '';
        rankScoreTypes = (cfg && cfg.scoreTypes) || [];   // 自定义积分类型 → 榜单切换入口
      } catch (e) { rankSeasons = []; seasonCfgDefaultId = ''; rankScoreTypes = []; }
      // 榜单已下线（如被停用）/ 参数非法 → 回落到内置积分榜
      if (!isKnownBoard(rankBoard)) rankBoard = 'points';
      // 选中的赛季已被删除 → 交回服务端按该榜单默认赛季解析
      if (rankSeason !== null && rankSeason !== '__all__' && !rankSeasons.some(s => s.id === rankSeason)) rankSeason = null;
      // rankSeason === null 时**不带 season 参数** → 服务端按「该榜单自己配置的默认赛季」解析
      // （每个榜单可单独设赛季：后台「榜单排名」页；未配置则回退全局最新赛季）
      const data = await api('/api/rankings?board=' + encodeURIComponent(rankBoard)
        + (rankSeason === null ? '' : '&season=' + encodeURIComponent(rankSeason))
        + (user && user.id ? '&selfId=' + encodeURIComponent(user.id) : ''));
      // 把服务端解析出的赛季同步回本地筛选器（否则切换器与实际数据不一致）
      const resolvedSeason = data.seasonId || '__all__';
      if (rankSeason !== resolvedSeason) {
        rankSeason = resolvedSeason;
        if (resolvedSeason === '__all__') rankYear = 'all';
        else {
          const _s = rankSeasons.find(s => s.id === resolvedSeason);
          rankYear = _s ? seasonYearOf(_s) : (rankYear === 'all' ? 'all' : rankYear);
        }
      }
      // 榜单清单：以服务端下发为准（含维度榜），供切换器渲染
      if (Array.isArray(data.boards) && data.boards.length) rankBoardsCache = data.boards;
      // 榜单元信息：优先取响应顶层字段；缺失时从 boards 列表里查（容错旧服务端）
      const _boardList = data.boards || [];
      const _bMeta = _boardList.find(b => b.id === (data.board || 'points')) || null;
      rankBoardMeta = {
        id: data.board || 'points',
        name: data.boardName || (_bMeta && _bMeta.name) || '积分',
        icon: data.boardIcon || (_bMeta && _bMeta.icon) || '',
        unit: data.boardUnit || (_bMeta && _bMeta.unit) || '分',
      };
      // 榜单可能在服务端被判定为无效（回落 points）→ 同步本地状态，避免切换器高亮错位
      rankBoard = rankBoardMeta.id;
      const rankings = data.rankings || [];
      const boardName = rankBoardMeta.name;
      const boardUnit = rankBoardMeta.unit;
      const isPointsBoard = rankBoardMeta.id === 'points';
      const isMasterBoard = rankBoardMeta.id === 'master';
      // 当前查看的赛季名（榜单头部展示）
      const _rsObj = rankSeasons.find(s => s.id === rankSeason);
      const rankSeasonLabel = rankSeason === '__all__' ? '终身累计' : ((_rsObj && _rsObj.name) || '未归类');
      // 本榜称号的评定依据（胜率 / 进圈次数 / 参赛场次 / 榜内积分）——由服务端下发，各榜不同
      const boardTierBasis = data.boardTierBasis || '榜单指标';
      const filterHtml = buildRankFilterHtml();
      if (!rankings.length) {
        el.innerHTML = filterHtml + `
          <div class="p-empty">
            <div class="icon">&#127941;</div>
            <div>暂无排行数据<br><span style="font-size:12px;">比赛结束后，${escapeHtml(boardName)}将自动统计</span></div>
          </div>`;
        return;
      }

      // 找到当前用户排名：先行内查找（在榜单前列时），否则用服务端下发的 self 行（万级用户只下发前 N 名）
      let myRank = 0;
      let meRow = null;
      if (user) {
        const idx = rankings.findIndex(r => r.memberNo === user.memberNo);
        if (idx >= 0) { myRank = idx + 1; meRow = rankings[idx]; }
        else if (data.self && data.self.memberNo === user.memberNo) { myRank = Number(data.self.rank) || 0; meRow = data.self; }
      }

      let html = filterHtml;
      // 我的排名摘要
      if (myRank > 0) {
        const me = meRow || rankings[myRank - 1];
        const meLife = me.lifetime || {};
        html += `
          <div class="mine-card rank-mine" style="text-align:center;">
            <div class="rank-mini-label">我的排名${isPointsBoard ? '' : ' · ' + escapeHtml(boardName)}</div>
            <div class="rank-big">第 ${myRank} <span>名</span></div>
            <div style="margin-top:6px;">${tierBadgeHtml(me.boardTier || me.tier)}</div>
            <div class="stat-row" style="margin-top:10px;">
              <div class="stat-box"><div class="num">${me.points}<span class="stat-unit">${escapeHtml(boardUnit)}</span></div><div class="label">${escapeHtml(boardName)}<span class="lb-sea">${escapeHtml(rankSeasonLabel)}</span></div></div>
              <div class="stat-box"><div class="num">${isMasterBoard ? (me.participations || 0) : (meLife.participations || 0)}</div><div class="label">${isMasterBoard ? '赛季参赛' : '总参赛'}</div></div>
              <div class="stat-box"><div class="num">${isMasterBoard ? (me.cashes || 0) : (meLife.cashes || 0)}</div><div class="label">${isMasterBoard ? '赛季进圈' : '总进圈'}</div></div>
              <div class="stat-box"><div class="num">${isMasterBoard ? (me.wins || 0) : (meLife.wins || 0)}</div><div class="label">${isMasterBoard ? '赛季冠军' : '总冠军'}</div></div>
            </div>
            <div class="rank-mine-note">
              ${isMasterBoard
                ? `仅统计<b>大师赛</b>场次 · 总参赛 ${meLife.participations || 0} · 总进圈 ${meLife.cashes || 0} · 总冠军 ${meLife.wins || 0} · 总积分 ${meLife.boardPoints || 0}`
                : '参赛 / 进圈 / 冠军为<b>全部累计</b>'}
            </div>
          </div>`;
      }

      // 排行榜头部（榜单名 / 赛季 / 人数 / 单位）
      const boardMeta0 = (rankBoardsCache || []).find(b => b.id === rankBoard) || rankBoardMeta;
      html += `<div class="rank-hero">
          <div class="rh-ico">${escapeHtml(boardMeta0.icon || '🏅')}</div>
          <div class="rh-main">
            <div class="rh-name">${escapeHtml(boardName)}排行榜</div>
            <div class="rh-sub">${escapeHtml(rankSeasonLabel)} · 共 <b>${rankings.length}</b> 人 · 单位「${escapeHtml(boardUnit)}」${isMasterBoard ? ' · 仅统计大师赛场次' : ''}</div>
          </div>
          <button type="button" class="rh-link" onclick="PlayerApp.showTierGuide()">段位说明</button>
        </div>`;
      // 前三名：只从「有参赛记录」的选手中取（新注册 / 0 分用户不进领奖台，放列表末尾）
      const podiumList = rankings.filter(r => r.participations > 0).slice(0, 3);
      const podiumIds = new Set(podiumList.map(r => String(r.id || r.memberNo)));
      const medals = ['&#129351;', '&#129352;', '&#129353;'];
      if (podiumList.length) {
        html += '<div class="podium">';
        podiumList.forEach((r, i) => {
          const rank = i + 1;
          html += `
            <div class="podium-card p${rank}" onclick="PlayerApp.showPlayerProfile('${r.id || r.memberNo}')">
              <div class="pd-crown">${rank === 1 ? '&#128081;' : '&#10022;'}</div>
              <div class="pd-avatar">${avatarHtml(r, 'p-avatar-lg')}<span class="pd-medal">${medals[i]}</span></div>
              <div class="pd-name">${escapeHtml(r.nickname)}</div>
              <div class="pd-tier">${tierBadgeHtml(r.boardTier || r.tier)}</div>
              <div class="pd-score">${r.points}<span>${escapeHtml(r.boardUnit || boardUnit)}</span></div>
              <div class="pd-stats">${r.participations} 场 · ${r.cashes} 进圈 · ${r.wins} 冠</div>
            </div>`;
        });
        html += '</div>';
      }
      // 第 4 名起（含 0 参赛 / 新注册用户）：分页渲染，人数多时先展示 30 条，点「加载更多」继续
      const restAll = rankings.filter(r => !podiumIds.has(String(r.id || r.memberNo)));
      // 自动展开到自己所在位置：新注册 / 0 分用户排在末尾时也能直接看到自己，无需「定位」按钮
      if (user) {
        const meIdx = restAll.findIndex(r => r.memberNo === user.memberNo);
        if (meIdx >= 0) rankVisible = Math.max(rankVisible, meIdx + 1);
      }
      const rest = restAll.slice(0, rankVisible);
      if (rest.length) {
        html += '<div class="rank-list">';
        rest.forEach((r, i) => {
          const rank = podiumList.length + i + 1;
          const isMe = user && r.memberNo === user.memberNo;
          html += `
            <div class="rank-row${isMe ? ' rank-me' : ''}" onclick="PlayerApp.showPlayerProfile('${r.id || r.memberNo}')">
              <div class="rank-num">${rank}</div>
              ${avatarHtml(r)}
              <div style="flex:1;">
                <div class="rank-name">${escapeHtml(r.nickname)}${isMe ? ' <span class="badge badge-registered">我</span>' : ''} <span class="rank-tier">${tierBadgeHtml(r.boardTier || r.tier)}</span></div>
                <div class="rank-sub">${isMasterBoard ? '大师赛 · ' : ''}${r.participations} 参赛 · ${r.cashes} 进圈 · ${r.wins} 冠军${r.participations ? ` · 胜率 ${r.winRate}%` : ' · 暂无战绩'}</div>
              </div>
              <div class="rank-score">${r.points}<span>${escapeHtml(r.boardUnit || boardUnit)}</span></div>
            </div>`;
        });
        html += '</div>';
      }
      const moreCount = restAll.length - rest.length;
      if (moreCount > 0) {
        html += `<div class="rank-more"><button type="button" class="btn btn-sm" onclick="PlayerApp.rankLoadMore()">加载更多（还有 ${moreCount} 人）</button></div>`;
      }
      el.innerHTML = html;
    } catch (e) {
      el.innerHTML = `
        <div class="p-empty">
          <div class="icon">&#128679;</div>
          <div>无法加载排行榜<br><span style="font-size:12px;">${escapeHtml(e.message)}</span></div>
        </div>`;
    }
  }

  // 历史成绩（独立页面） =======

  async function renderHistory() {
    const el = document.getElementById('appBody');
    el.innerHTML = loadingHtml();
    try {
      // 赛季列表（首次进入拉取；赛季改动后可在赛季下拉里切到"全部年份"复位）
      if (!histSeasons.length) {
        try { const cfg = await api('/api/config'); histSeasons = (cfg && cfg.seasons) || []; seasonCfgDefaultId = (cfg && cfg.defaultSeasonId) || ''; } catch (e) { histSeasons = []; }
      }
      // 首次进入 / 选中赛季已失效 → 默认最新赛季（无赛季则累计）
      if (histSeason === null || (histSeason !== '__all__' && !histSeasons.some(s => s.id === histSeason))) {
        const ls = latestSeasonOf(histSeasons, seasonCfgDefaultId);
        histSeason = ls ? ls.id : '__all__';
        histYear = ls ? seasonYearOf(ls) : 'all';
      }
      const data = await api('/api/me/history?token=' + encodeURIComponent(token) + '&season=' + encodeURIComponent(histSeason));
      if (data.user) user = data.user;
      histSeasons = data.seasons || histSeasons;
      histSeasonName = data.seasonName || '';
      const history = (data.history || []).slice();
      const statsS = (data.stats && data.stats.season) || {};
      const statsL = (data.stats && data.stats.lifetime) || {};
      const total = (typeof data.total === 'number') ? data.total : (statsL.participations || 0);
      const tier = user.tier || null;
      const scopeLabel = histSeason === '__all__' ? '全部 · 累计' : (histSeasonName || '本赛季');
      const _isAllScope = (histSeason === '__all__' || !data.seasonId || data.seasonId === '__all__');

      let html = buildHistFilterHtml() + `
        <div class="mine-card">
          <div class="mine-head">
            ${avatarHtml(user)}
            <div style="flex:1;">
              <div class="mine-name">${escapeHtml(user.nickname)} <span class="mine-no">#${String(user.memberNo || 0).padStart(7, '0')}</span> ${tierBadgeHtml(tier)}</div>
              <div class="mine-phone">总计 ${total} 场 · 当前筛选（${escapeHtml(scopeLabel)}）${history.length} 场</div>
            </div>
          </div>
          <div class="stat-row">
            <div class="stat-box"><div class="num">${statsL.participations || 0}</div><div class="label">总参赛</div></div>
            <div class="stat-box"><div class="num">${statsL.cashes || 0}</div><div class="label">总进圈</div></div>
            <div class="stat-box"><div class="num">${statsL.wins || 0}</div><div class="label">总冠军</div></div>
            <div class="stat-box"><div class="num">${statsL.points || 0}</div><div class="label">总积分</div></div>
          </div>
          ${_isAllScope ? '' : `
          <div class="stat-row" style="margin-top:8px;">
            <div class="stat-box"><div class="num">${statsS.participations || 0}</div><div class="label">${escapeHtml(scopeLabel)}参赛</div></div>
            <div class="stat-box"><div class="num">${statsS.cashes || 0}</div><div class="label">${escapeHtml(scopeLabel)}进圈</div></div>
            <div class="stat-box"><div class="num">${statsS.wins || 0}</div><div class="label">${escapeHtml(scopeLabel)}冠军</div></div>
            <div class="stat-box"><div class="num">${statsS.points || 0}</div><div class="label">${escapeHtml(scopeLabel)}积分</div></div>
          </div>`}
          <div style="font-size:12px;color:var(--color-text-dim);margin-top:10px;padding-top:10px;border-top:1px dashed var(--color-border);line-height:1.8;">
            上排为<b>总计</b>（全部累计，含总亚军 ${statsL.runnerUps || 0} · 总季军 ${statsL.thirds || 0}）${_isAllScope ? '；当前为「全部 · 累计」口径' : ` · 下排为<b>${escapeHtml(scopeLabel)}</b>`}
          </div>
        </div>`;

      html += `<div class="section-title">&#128202; 历史成绩 · ${escapeHtml(scopeLabel)}（${history.length} 场 / 总计 ${total} 场）</div>`;
      if (history.length === 0) {
        html += `<div class="list-item" style="color:var(--color-text-dim);text-align:center;font-size:13px;">${total > 0 ? '当前筛选范围内没有比赛记录，可切换赛季查看' : '还没有比赛记录，参赛并完赛后这里会展示你的名次、奖励门票、月票与积分'}</div>`;
      } else {
        for (const h of history) {
          const histTypeLabel = EVENT_TYPE_LABELS[h.tournamentType] || '日赛';
          const histTypeClass = h.tournamentType && h.tournamentType.startsWith('entertainment') ? 'type-entertainment' : 'type-regular';
          const hStart = h.startedAt ? new Date(h.startedAt).toLocaleString('zh-CN') : '';
          const hEnd = h.finishedAt ? new Date(h.finishedAt).toLocaleString('zh-CN') : '';
          // 奖励改为「胶囊」呈现，比逗号串联更高级、更好扫读
          const chips = [];
          if (h.ticketsAwarded) chips.push(`&#127915; +${h.ticketsAwarded} 张门票`);
          if (h.monthlyAwarded) chips.push(`&#128197; +${h.monthlyAwarded} 张月票`);
          if (h.points) chips.push(`&#11088; +${h.points} 积分`);
          (Array.isArray(h.customRewards) ? h.customRewards : []).forEach(c => {
            if (c && Number(c.value) > 0) chips.push(`&#127942; ${escapeHtml(c.name || '奖励')} ×${c.value}`);
          });
          // 特殊奖品（文字，管理员手动发放）：显示内容与领取状态
          if (h.specialPrize) chips.push(`&#127873; ${escapeHtml(h.specialPrize)}${h.specialPrizeIssued ? '（已发放）' : '（待发放）'}`);
          const posText = h.position === 1 ? '冠军' : h.position === 2 ? '亚军' : h.position === 3 ? '季军'
            : (h.position ? `第 ${h.position} 名` : (h.result || ''));
          const posCls = h.position === 1 ? 'is-1' : h.position === 2 ? 'is-2' : h.position === 3 ? 'is-3' : '';
          // 赛事标签 / 特点（战绩卡片直接展示，让成绩更有辨识度）
          const hTags = Array.isArray(h.tags) ? h.tags : [];
          const hFeatures = String(h.features || '').trim();
          const featHtml = hFeatures ? `<span class="h-feature">${escapeHtml(hFeatures)}</span>` : '';
          const tagsHtml = hTags.length ? hTags.map(t => `<span class="h-tag">${escapeHtml(t)}</span>`).join('') : '';
          html += `
            <div class="h-item list-item" onclick="PlayerApp.showHistoryDetail('${h.tournamentId}')">
              <div class="h-main">
                <div class="h-head">
                  <span class="h-name">${escapeHtml(h.tournamentName)} <span class="t-type-badge ${histTypeClass}">${escapeHtml(histTypeLabel)}</span></span>
                  <span class="h-when">${escapeHtml(String(h.date || '').slice(0, 10))}</span>
                </div>
                ${(featHtml || tagsHtml) ? `<div class="h-tags">${featHtml}${tagsHtml}</div>` : ''}
                <div class="h-facts">
                  <div class="h-fact">&#128101; ${h.totalPlayers} 人参赛</div>
                  ${(hStart || hEnd) ? `<div class="h-fact">&#128336; ${hStart ? '开赛 ' + escapeHtml(hStart) : ''}${hEnd ? ' · 结束 ' + escapeHtml(hEnd) : ''}</div>` : ''}
                </div>
                ${chips.length ? `<div class="h-chips"><span class="h-chips-label">&#127873; 获得奖励</span>${chips.map(c => `<span class="h-chip">${c}</span>`).join('')}</div>` : ''}
                ${h.pointsBlocked ? `<div class="anti-farm-tag" title="${escapeAttr((h.pointsBlocked.reasons || []).join('；'))}">🛡 本场积分未计入（防刷分）</div>` : ''}
                <div class="h-foot"><span class="h-pos ${posCls}">${escapeHtml(posText)}</span><span class="h-more">查看详情 ›</span></div>
              </div>
            </div>`;
        }
      }
      el.innerHTML = html;
    } catch (e) {
      if (e.status === 401 || e.status === 403) {
        toast(e.status === 403 ? '账号已被禁用，请联系管理员' : '登录已失效，请重新登录', 'warning');
        return doLogout();
      }
      el.innerHTML = `
        <div class="p-empty">
          <div class="icon">&#128679;</div>
          <div>无法加载历史成绩<br><span style="font-size:12px;">${escapeHtml(e.message)}</span></div>
          <div style="margin-top:14px;"><button class="btn" onclick="PlayerApp.switchTab('history')">重试</button></div>
        </div>`;
    }
  }

  // 查看其他选手档案 =======

  async function showPlayerProfile(memberNoOrId) {
    if (!memberNoOrId) return;
    showModal('选手档案', loadingInlineHtml(), '<button class="btn" onclick="PlayerApp.closeModal()">关闭</button>');
    try {
      const data = await api('/api/user-profile/' + encodeURIComponent(memberNoOrId) + (token ? '?token=' + encodeURIComponent(token) : ''));
      const u = data.user;
      const h = data.recentHistory || [];
      // 注册用户之间不可查看他人详细战绩：由服务端权威判定（canViewHistory = 管理员或本人），
      // 非本人整块不渲染（连标题/提示都不显示，与小程序一致）
      const canViewHistory = !!data.canViewHistory;
      const stats = u.stats || {};
      const tier = u.tier || null;
      // 双口径：season = 本赛季（默认展示赛季）｜ lifetime = 全部累计
      const _ps = (stats && stats.season) || {};
      const _pl = (stats && stats.lifetime) || {};
      const _pv = (o, k, d) => (o && typeof o[k] === 'number') ? o[k] : d;
      const psPart = _pv(_ps, 'participations', stats.participations || 0);
      const psCash = _pv(_ps, 'cashes', stats.cashes || 0);
      const psWin = _pv(_ps, 'wins', stats.wins || 0);
      const psPts = _pv(_ps, 'points', stats.points || 0);
      const plPart = _pv(_pl, 'participations', stats.participations || 0);
      const plCash = _pv(_pl, 'cashes', stats.cashes || 0);
      const plWin = _pv(_pl, 'wins', stats.wins || 0);
      const plPts = _pv(_pl, 'points', stats.points || 0);
      const seasonScope = u.seasonName || '本赛季';
      const hasSeasonScope = !!(u.seasonId && u.seasonId !== '__all__');
      const modalBody = document.querySelector('.modal-body');
      if (modalBody) {
        modalBody.innerHTML = `
          <div style="text-align:center;margin-bottom:14px;">
            <div style="display:flex;justify-content:center;">${avatarHtml(u, 'p-avatar-lg')}</div>
            <div style="font-size:20px;font-weight:700;margin-top:8px;">${escapeHtml(u.nickname)} <span class="rank-no">#${String(u.memberNo || 0).padStart(7, '0')}</span></div>
            <div style="margin-top:6px;">${tierBadgeHtml(tier)}</div>
          </div>
          <div class="stat-row">
            <div class="stat-box"><div class="num">${plPart}</div><div class="label">总参赛</div></div>
            <div class="stat-box"><div class="num">${plCash}</div><div class="label">总进圈</div></div>
            <div class="stat-box"><div class="num">${plWin}</div><div class="label">总冠军</div></div>
            <div class="stat-box"><div class="num">${plPts}</div><div class="label">总积分</div></div>
          </div>
          ${hasSeasonScope ? `
          <div class="stat-row" style="margin-top:8px;">
            <div class="stat-box"><div class="num">${psPart}</div><div class="label">本赛季参赛</div></div>
            <div class="stat-box"><div class="num">${psCash}</div><div class="label">本赛季进圈</div></div>
            <div class="stat-box"><div class="num">${psWin}</div><div class="label">本赛季冠军</div></div>
            <div class="stat-box"><div class="num">${psPts}</div><div class="label">本赛季积分</div></div>
          </div>
          <div style="font-size:12px;color:var(--color-text-dim);text-align:center;margin-top:8px;line-height:1.8;">
            上排为<b>总计</b>（全部累计）· 下排为<b>本赛季</b>（${escapeHtml(seasonScope)}）
          </div>` : `
          <div style="font-size:12px;color:var(--color-text-dim);text-align:center;margin-top:8px;line-height:1.8;">
            上排为<b>总计</b>（全部累计）；尚未配置赛季
          </div>`}
          ${canViewHistory ? `
          <div class="section-title" style="font-size:14px;margin-top:14px;">&#128202; 最近战绩（${h.length} 场）</div>
          ${h.length === 0
            ? `<div class="list-item" style="text-align:center;color:var(--color-text-dim);font-size:13px;">暂无比赛记录</div>`
            : h.map(rec => {
                const recStart = rec.startedAt ? new Date(rec.startedAt).toLocaleString('zh-CN') : '';
                const recEnd = rec.finishedAt ? new Date(rec.finishedAt).toLocaleString('zh-CN') : '';
                return `
                <div class="list-item">
                  <div class="list-item-head">
                    <span class="list-item-title">${escapeHtml(rec.tournamentName)}</span>
                    <span class="tx-amount ${rec.position === 1 ? 'plus' : ''}">${rec.position === 1 ? '🏆 冠军' : `第${rec.position}名`}</span>
                  </div>
                  <div class="list-item-sub">
                    ${recStart || recEnd ? `开赛 ${recStart || '—'} · 结束 ${recEnd || '—'} · ` : `${new Date(rec.date).toLocaleDateString('zh-CN')} · `}${rec.totalPlayers}人参赛
                    ${rec.ticketsAwarded ? ` · 🎫 +${rec.ticketsAwarded} 张` : ''}
                    ${rec.monthlyAwarded ? ` · 🗓 +${rec.monthlyAwarded} 张月票` : ''}
                    ${rec.points ? ` · ⭐ +${rec.points} 分` : ''}
                  </div>
                </div>`;
              }).join('')}` : ''}
        `;
      }
    } catch (e) {
      closeModal();
      toast(e.message || '无法加载档案', 'error');
    }
  }

  // 榜单说明 / 段位：**按当前榜单**展示（每个榜单一套称号阶梯，另附账户积分段位作对照）
  async function showTierGuide() {
    const board = rankBoard || 'points';
    let g = null;
    try {
      g = await api('/api/tier-guide?board=' + encodeURIComponent(board));
    } catch (e) { /* 拉取失败用极简兜底 */ }
    if (!g) return toast('无法加载榜单说明', 'error');
    const tiers = g.tiers || [];
    const tierRows = tiers.map(t => `
      <div class="list-item guide-tier">
        <span class="gt-ico">${escapeHtml(t.icon || '')}</span>
        <div class="gt-main">
          <div class="gt-name">${escapeHtml(t.name)} <span class="gt-range">${escapeHtml(t.range || (t.min != null ? t.min + ' 分' : ''))}</span></div>
          ${t.desc ? `<div class="gt-desc">${escapeHtml(t.desc)}</div>` : ''}
        </div>
        <span class="tier-badge" style="color:${t.color || 'var(--color-gold)'};border-color:${t.color || 'var(--color-gold)'};">${escapeHtml(t.icon || '')} ${escapeHtml(t.name)}</span>
      </div>`).join('');
    // 说明文案里的 **粗体** 标记 → 高亮
    const introHtml = markBold(escapeHtml(g.intro || ''));
    showModal(`${g.boardIcon || ''} ${g.boardName || ''} · 段位说明`, `
      <div class="guide-intro">${introHtml}${g.boardTierBasis ? `<span class="guide-basis">${escapeHtml(g.boardTierBasis)}</span>` : ''}</div>
      ${tiers.length ? `<div class="guide-sec-title">段位 · 门槛</div>${tierRows}` : ''}
    `, '<button class="btn" onclick="PlayerApp.closeModal()">关闭</button>');
  }
  // 把文案里的 **xx** 渲染成高亮（先 escapeHtml 再替换，避免 XSS）
  function markBold(s) {
    return String(s).replace(/\*\*([^*]+)\*\*/g, '<b class="guide-hl">$1</b>');
  }

  // 历史比赛详情 =======
  async function showHistoryDetail(tournamentId) {
    if (!tournamentId) return toast('缺少比赛信息', 'error');
    showModal('比赛详情', loadingInlineHtml(), '<button class="btn" onclick="PlayerApp.closeModal()">关闭</button>');
    try {
      const data = await api('/api/tournament-history/' + encodeURIComponent(tournamentId));
      const t = data.tournament || {};
      const standings = data.standings || [];
      const stats = data.stats || {};
      // 我在这场比赛中的记录
      const my = standings.find(s => s.memberId && s.memberId === (user && user.id));
      const statusMap = { pending: '待开始', running: '进行中', paused: '已暂停', finished: '已结束' };
      const detailTypeLabel = EVENT_TYPE_LABELS[t.type] || '日赛';
      const detailTypeClass = t.type && t.type.startsWith('entertainment') ? 'type-entertainment' : 'type-regular';
      const hdTags = Array.isArray(t.tags) ? t.tags : [];
      const header =
        '<div style="text-align:center;margin-bottom:10px;">' +
        '<div style="font-size:18px;font-weight:700;display:flex;justify-content:center;align-items:center;gap:6px;flex-wrap:wrap;">' + escapeHtml(t.name || '未命名比赛') + ' <span class="t-type-badge ' + detailTypeClass + '">' + escapeHtml(detailTypeLabel) + '</span></div>' +
        '<div style="font-size:12px;color:var(--color-text-dim);margin-top:4px;">' +
        (statusMap[t.status] || t.status) + ' · ' +
        (t.startedAt ? '开赛 ' + new Date(t.startedAt).toLocaleString('zh-CN') : '') +
        (t.finishedAt ? ' · 结束 ' + new Date(t.finishedAt).toLocaleString('zh-CN') : '') +
        '</div>' +
        (hdTags.length ? '<div class="t-tags" style="justify-content:center;margin-top:8px;">' + hdTags.map(x => '<span class="t-tag">' + escapeHtml(x) + '</span>').join('') + '</div>' : '') +
        '</div>';
      let myCard = '<div style="font-size:12px;color:var(--color-text-dim);margin:8px 0;">（未找到你在本场的数据）</div>';
      if (my) {
        const cash = my.cash || {};
        // 有才显示：奖励类项目仅在有值（>0）时占位，避免出现「月票 -」这类空卡片
        const myBoxes = [];
        myBoxes.push({ n: my.position, l: '我的名次' });
        if (cash.tickets) myBoxes.push({ n: '+' + cash.tickets, l: '奖励门票' });
        if (cash.monthly) myBoxes.push({ n: '+' + cash.monthly, l: '月票' });
        if (cash.points) myBoxes.push({ n: '+' + cash.points, l: '奖励积分' });
        myBoxes.push({ n: my.status === 'eliminated' ? '已淘汰' : '在赛', l: '我的状态' });
        myCard =
          '<div style="display:grid;grid-template-columns:repeat(' + myBoxes.length + ',1fr);gap:8px;margin:10px 0;">' +
          myBoxes.map(b => '<div class="stat-box"><div class="num">' + b.n + '</div><div class="label">' + b.l + '</div></div>').join('') +
          '</div>' +
          '<div style="font-size:12px;color:var(--color-text-dim);margin-bottom:10px;">我的带入：起始 ' + (t.startingStack || 0).toLocaleString() +
          ' · Rebuy ' + my.rebuyCount + ' 次 · Addon ' + my.addonCount + ' 次' +
          (my.status === 'eliminated' ? ' · 已淘汰' : ' · 在赛') + '</div>' +
          (cash.custom && cash.custom.length ? '<div style="font-size:13px;color:var(--color-gold);margin-bottom:10px;">🏆 额外奖励：' + cash.custom.map(c => escapeHtml(c.name || '奖励') + ' ×' + c.value).join('、') + '</div>' : '');
      }
      // 有才显示：报名人数/剩余为基本盘始终展示；Rebuy/Addon 为 0 时不占位
      const sumBoxes = [];
      sumBoxes.push({ n: (stats.totalPlayers || 0), l: '报名人数' });
      sumBoxes.push({ n: (stats.remainingPlayers || 0), l: '剩余' });
      if (stats.rebuyCount) sumBoxes.push({ n: stats.rebuyCount, l: '总Rebuy' });
      if (stats.addonCount) sumBoxes.push({ n: stats.addonCount, l: '总Addon' });
      const summary =
        '<div style="display:grid;grid-template-columns:repeat(' + sumBoxes.length + ',1fr);gap:8px;margin:10px 0;">' +
        sumBoxes.map(b => '<div class="stat-box"><div class="num">' + b.n + '</div><div class="label">' + b.l + '</div></div>').join('') +
        '</div>';
      // 参赛人员 + 排名表
      let rowsHtml = '';
      if (standings.length === 0) {
        rowsHtml = '<div class="list-item" style="text-align:center;color:var(--color-text-dim);font-size:12px;">暂无选手数据</div>';
      } else {
        rowsHtml = standings.map(s => {
          const isMe = my && s.memberId === my.memberId;
          const posCls = s.position <= 3 ? 'top' : '';
          const resultLabel = s.position === 1 ? '🏆 冠军' : (s.cash ? (s.position === 2 ? '🥈 亚军' : (s.position === 3 ? '🥉 季军' : `第${s.position}名`)) : (s.status === 'eliminated' ? '已淘汰' : '在赛'));
          const cashBits = [];
          if (s.cash && s.cash.tickets) cashBits.push('🎫+' + s.cash.tickets);
          if (s.cash && s.cash.monthly) cashBits.push('🗓+' + s.cash.monthly);
          if (s.cash && s.cash.points) cashBits.push('⭐+' + s.cash.points);
          if (s.cash && Array.isArray(s.cash.custom)) s.cash.custom.forEach(c => cashBits.push(escapeHtml(c.name || '奖励') + '×' + c.value));
          return `
            <div class="list-item hd-row${isMe ? ' hd-me' : ''}">
              <span class="hd-rank ${posCls}">${s.position}</span>
              ${avatarHtml({ avatar: s.avatar, nickname: s.name }, 'p-avatar-sm')}
              <div class="hd-info">
                <div class="hd-name">${isMe ? '⭐ ' : ''}${escapeHtml(s.name)}${isMe ? '（我）' : ''}</div>
                <div class="hd-sub">筹码 ${(s.stack || 0).toLocaleString()} · Rebuy ${s.rebuyCount} · Addon ${s.addonCount}${cashBits.length ? ' · ' + cashBits.join(' · ') : ''}</div>
              </div>
              <span class="hd-tag ${s.position <= 3 ? 'is-top' : ''}">${resultLabel}</span>
            </div>`;
        }).join('');
      }
      const modalBody = document.querySelector('.modal-body');
      if (modalBody) {
        modalBody.innerHTML = header + myCard + summary +
          `<div class="section-title" style="font-size:14px;margin-top:12px;">&#128101; 参赛人员与最终排名（${standings.length} 人）</div>` + rowsHtml;
      }
    } catch (e) {
      const modalBody = document.querySelector('.modal-body');
      if (modalBody) modalBody.innerHTML = '<div style="text-align:center;color:var(--color-text-dim);padding:20px;font-size:13px;">' + escapeHtml(e.message || '无法加载比赛详情') + '</div>';
    }
  }

  function showEditProfileModal() {
    if (!user) return toast('请先登录', 'error');
    // 预设头像列表（emoji）
    const presetAvatars = ['&#129313;', '&#128054;', '&#128047;', '&#129409;', '&#128049;', '&#128018;', '&#129432;', '&#129428;', '&#129430;', '&#128038;', '&#129416;', '&#129418;', '&#127800;', '&#127802;', '&#9824;', '&#9829;', '&#9830;', '&#9827;', '&#127922;', '&#127918;'];
    const avatarHtml = presetAvatars.map(emoji =>
      `<div class="avatar-pick" data-emoji="${emoji}" onclick="PlayerApp.selectAvatar(this)">${emoji}</div>`
    ).join('');
    const currentPreview = user.avatar
      ? (isSafeAvatarImg(user.avatar)
          ? `<img class="p-avatar-img" src="${user.avatar}" style="width:48px;height:48px;border-radius:50%;">`
          : escapeHtml(user.avatar))
      : '<span style="color:var(--color-text-dim);">（默认首字母）</span>';
    const currentPreviewBig = user.avatar
      ? (isSafeAvatarImg(user.avatar)
          ? `<img class="p-avatar-img" src="${user.avatar}" style="width:100%;height:100%;border-radius:50%;object-fit:cover;">`
          : `<span style="font-size:34px;line-height:1;">${escapeHtml(user.avatar)}</span>`)
      : `<span class="avatar-uploader-letter">${escapeHtml((user.nickname || '?').charAt(0))}</span>`;

    showModal('编辑资料', `
      <div class="form-group">
        <label class="form-label">账号名</label>
        <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
          <code style="font-size:15px;">@${escapeHtml(user.username || '-')}</code>
          ${user.usernameChanged
            ? '<span class="mine-hint">已修改（不可再改）</span>'
            : '<button type="button" class="btn btn-sm btn-link" onclick="PlayerApp.showRenameUsernameModal()">修改（仅一次）</button>'}
        </div>
        ${user.usernameChanged ? '' : '<div class="field-tip">账号名用于登录，仅可修改一次；点击「修改（仅一次）」单独弹窗操作。</div>'}
      </div>
      <div class="form-group">
        <label class="form-label">昵称</label>
        <input class="input input-lg" id="edit_nickname" value="${escapeHtml(user.nickname)}" maxlength="20">
      </div>
      <div class="form-group">
        <label class="form-label">头像</label>
        <div class="avatar-uploader">
          <div class="avatar-uploader-preview" id="avatarDrop" role="button" tabindex="0" title="点击上传图片头像" onclick="PlayerApp.pickAvatarFile()">
            ${currentPreviewBig}
            <span class="avatar-uploader-overlay">&#128247; 更换</span>
          </div>
          <div class="avatar-uploader-side">
            <button type="button" class="btn btn-primary btn-sm" onclick="PlayerApp.pickAvatarFile()">&#128247; 上传图片头像</button>
            <button type="button" class="btn btn-sm" onclick="PlayerApp.clearAvatar()">清除头像</button>
            <input type="file" id="avatarFile" accept="image/*" style="display:none;" onchange="PlayerApp.handleAvatarFile(this)">
            <div class="bulk-hint" style="margin-top:8px;line-height:1.7;">图片将压缩至 128×128 以内、≤200KB 保存；不设头像时显示昵称首字母。也可在下方选择表情头像。</div>
          </div>
        </div>
      </div>
      <div class="form-group">
        <label class="form-label">或选择表情头像</label>
        <div class="avatar-grid">
          ${avatarHtml}
        </div>
        <div class="bulk-hint" style="margin-top:6px;">已选：<span id="selectedAvatar" style="font-size:20px;">${currentPreview}</span></div>
      </div>
    `, `
      <button class="btn" onclick="PlayerApp.closeModal()">取消</button>
      <button class="btn btn-gold" onclick="PlayerApp.confirmEditProfile()">保存</button>
    `);
    // 标记当前选中
    if (user.avatar && !isSafeAvatarImg(user.avatar)) {
      const match = document.querySelector(`.avatar-pick[data-emoji="${user.avatar}"]`);
      if (match) match.classList.add('selected');
    }
    window._selectedAvatar = user.avatar || '';
  }

  // 把当前选中的头像（dataURL / emoji / 首字母）渲染进圆形预览框
  function setAvatarDrop(val) {
    const drop = document.getElementById('avatarDrop');
    if (!drop) return;
    if (val && isSafeAvatarImg(val)) {
      drop.innerHTML = `<img class="p-avatar-img" src="${val}" style="width:100%;height:100%;border-radius:50%;object-fit:cover;">`;
    } else if (val && val.length <= 20) {
      drop.innerHTML = `<span style="font-size:34px;line-height:1;">${escapeHtml(val)}</span>`;
    } else {
      drop.innerHTML = `<span class="avatar-uploader-letter">${escapeHtml((user.nickname || '?').charAt(0))}</span>`;
    }
  }

  function pickAvatarFile() {
    const input = document.getElementById('avatarFile');
    if (input) input.click();
  }

  function clearAvatar() {
    window._selectedAvatar = '';
    setAvatarDrop('');
    document.querySelectorAll('.avatar-pick').forEach(e => e.classList.remove('selected'));
    toast('已清除头像，将显示昵称首字母', 'info');
  }

  function handleAvatarFile(input) {
    const file = input.files && input.files[0];
    if (!file) return;
    if (file.size > 3 * 1024 * 1024) return toast('图片过大，请选择 ≤3MB 的图片', 'error');
    const reader = new FileReader();
    reader.onload = (ev) => {
      const img = new Image();
      img.onload = () => {
        // 压缩到 128x128（canvas）
        const canvas = document.createElement('canvas');
        const size = 128;
        canvas.width = size; canvas.height = size;
        const ctx = canvas.getContext('2d');
        const minSide = Math.min(img.width, img.height);
        const sx = (img.width - minSide) / 2;
        const sy = (img.height - minSide) / 2;
        ctx.drawImage(img, sx, sy, minSide, minSide, 0, 0, size, size);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.85);
        if (dataUrl.length > 200 * 1024) return toast('图片压缩后仍超过 200KB，请换更小的图片', 'error');
        window._selectedAvatar = dataUrl;
        // 更新圆形预览 + 已选提示
        setAvatarDrop(dataUrl);
        const sel = document.getElementById('selectedAvatar');
        if (sel) sel.innerHTML = `<img class="p-avatar-img" src="${dataUrl}" style="width:32px;height:32px;border-radius:50%;">`;
        // 清除表情选中态
        document.querySelectorAll('.avatar-pick').forEach(e => e.classList.remove('selected'));
        toast('头像已选取，点击保存生效', 'success');
      };
      img.onerror = () => toast('图片解析失败', 'error');
      img.src = ev.target.result;
    };
    reader.readAsDataURL(file);
  }

  function selectAvatar(el) {
    document.querySelectorAll('.avatar-pick').forEach(e => e.classList.remove('selected'));
    el.classList.add('selected');
    const emoji = el.dataset.emoji;
    window._selectedAvatar = emoji;
    setAvatarDrop(emoji);
    document.getElementById('selectedAvatar').textContent = emoji;
  }

  async function confirmEditProfile() {
    const nickname = document.getElementById('edit_nickname').value.trim();
    const avatar = window._selectedAvatar || '';
    if (!nickname) return toast('请输入昵称', 'error');
    closeModal();
    try {
      const data = await api('/api/update-profile', { method: 'POST', body: JSON.stringify({ token, nickname, avatar }) });
      user = data.user;
      renderHeader();
      toast('资料已更新', 'success');
      renderMine();
    } catch (e) {
      toast(e.message, 'error');
    }
  }

  // ====== 全站通知（公告）弹窗（web 端，与小程序 notice-popup 组件口径一致）======

  let noticeImageUrls = [];
  let noticeFileList = [];

  function fmtNoticeSize(n) {
    const b = Number(n) || 0;
    if (b < 1024) return b + ' B';
    if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' KB';
    return (b / 1024 / 1024).toFixed(2) + ' MB';
  }

  function noticeFileIcon(name, mime) {
    const s = String(name || '') + ' ' + String(mime || '');
    if (/pdf/i.test(s)) return '📕';
    if (/word|docx?|wps/i.test(s)) return '📘';
    if (/sheet|excel|xlsx?|csv/i.test(s)) return '📗';
    if (/presentation|powerpoint|pptx?/i.test(s)) return '📙';
    if (/image\//i.test(s)) return '🖼';
    if (/zip|rar|7z/i.test(s)) return '🗜';
    return '📎';
  }

  // 注册用户打开页面时弹一次全站通知；未开启通知不弹、未登录不弹
  // ⚠️ 铁律：公告**绝不插队**。只要用户已经开始操作（点开了设置/邮箱/改密等任意弹窗，
  //    或页面任意一次点击），本次会话就彻底放弃弹公告 —— 早期版本「让位后 2s 重试」会在
  //    用户于设置里点「更换邮箱」的瞬间抢到空容器，表现为「点更换邮箱却弹出公告」。
  let noticeAbandoned = false;   // 本次会话已放弃（已弹过 / 用户已在操作 / 未登录）
  let noticeUserActed = false;   // 用户是否已经在页面上做过操作（点击 / 触摸 / 按键）
  (function bindNoticeUserActed() {
    const mark = () => { if (token) noticeUserActed = true; }; // 登录后（应用内）的操作才算「用户正在做事」
    if (typeof document === 'undefined') return;
    ['pointerdown', 'touchstart', 'keydown'].forEach((ev) => {
      document.addEventListener(ev, mark, true);
    });
  })();
  function anyPlayerModalOpen() {
    const mc = document.getElementById('modalContainer');
    if (mc && mc.children.length) return true;
    // 兜底：任何自定义遮罩层（灯箱 / PDF 预览等）打开时也算「用户正在操作」
    return !!document.querySelector('.modal-overlay');
  }

  async function maybeShowNotice(attempt) {
    if (noticeAbandoned) return;
    if (!token) { noticeAbandoned = true; return; } // 仅注册用户（已登录）弹窗
    // 用户已经在操作（含刚点开设置 → 邮箱）：本次会话不再弹，避免打断表单填写
    if (noticeUserActed || anyPlayerModalOpen()) { noticeAbandoned = true; return; }
    noticeAbandoned = true; // 先占位，防止并发重复进入；真正弹不出时也不影响后续（本次会话只处理一次）
    let n = null;
    try {
      const cfg = await api('/api/config');
      n = (cfg && cfg.notice) || null;
    } catch (e) { return; }
    if (!n || !n.enabled) return;
    // 二次确认：请求期间用户若已开始操作（打开弹窗 / 点击页面）→ 直接放弃，绝不覆盖当前弹窗
    if (noticeUserActed || anyPlayerModalOpen()) return;
    renderNoticeModal(n);
  }

  // 公告正文：先转义 HTML，再把 http(s)/www 链接转成可点击锚点（新标签打开）
  function linkifyText(text) {
    const esc = escapeHtml(String(text == null ? '' : text));
    return esc.replace(/(https?:\/\/[^\s<>"']+|www\.[^\s<>"']+)/gi, (m) => {
      const href = /^https?:\/\//i.test(m) ? m : 'https://' + m;
      return `<a class="notice-link" href="${escapeAttr(href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(m)}</a>`;
    });
  }

  // 渲染公告弹窗（自动弹出 与「我的 → 公告」手动查看 共用）
  function renderNoticeModal(n) {
    const imgs = (Array.isArray(n.images) ? n.images : []).filter(x => x && x.url);
    const atts = (Array.isArray(n.attachments) ? n.attachments : []).filter(x => x && x.url);
    // 正文：white-space:pre-wrap 保留换行；emoji 原样输出；链接自动转 <a> 可点击
    let body = `<div style="white-space:pre-wrap;font-size:14px;line-height:1.8;color:var(--color-text);max-height:46vh;overflow-y:auto;">${linkifyText(n.content || '')}</div>`;
    if (imgs.length) {
      body += `<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(120px,1fr));gap:8px;margin-top:12px;">` +
        imgs.map(x => `<img src="${escapeHtml(x.url)}" alt="${escapeHtml(x.name || '图片')}" style="width:100%;height:96px;object-fit:cover;border-radius:8px;cursor:zoom-in;border:1px solid var(--color-border);" onclick="PlayerApp.previewNoticeImage('${escapeHtml(x.url)}')">`).join('') +
        `</div>`;
    }
    if (atts.length) {
      // 附件：不提供下载，点击直接在弹窗内预览（PDF 内嵌 / 图片灯箱 / 其它格式新标签预览）
      body += `<div style="margin-top:12px;display:flex;flex-direction:column;gap:8px;">` + atts.map((x, i) =>
        `<div data-nf="${i}" onclick="PlayerApp.previewNoticeFile(${i})" style="display:flex;align-items:center;gap:10px;padding:10px 12px;border:1px solid var(--color-border);border-radius:10px;cursor:pointer;background:var(--color-bg-2);">` +
          `<span style="font-size:20px;">${noticeFileIcon(x.name, x.mime)}</span>` +
          `<span style="flex:1;min-width:0;">` +
            `<span style="display:block;font-size:13px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(x.name || '附件')}</span>` +
            `<span style="display:block;font-size:11px;color:var(--color-text-dim);">${fmtNoticeSize(x.size)} · 点击预览</span>` +
          `</span>` +
          `<span style="font-size:12px;color:var(--color-text-dim);">👁</span>` +
        `</div>`).join('') + `</div>`;
    }
    noticeFileList = atts;
    noticeImageUrls = imgs.map(x => x.url);
    showModalHtmlTitle('📢 ' + escapeHtml(n.title || '通知'), body,
      `<button class="btn btn-primary" style="width:100%;" onclick="PlayerApp.closeModal()">我知道了</button>`);
  }

  // 「我的」页右上角「公告」按钮：随时可查看当前全站公告（与进入时自动弹的公告同一份）
  async function showNoticeModal() {
    try {
      const cfg = await api('/api/config');
      const n = (cfg && cfg.notice) || null;
      const empty = !n || !n.enabled || (!String(n.content || '').trim()
        && !(Array.isArray(n.images) ? n.images : []).filter(x => x && x.url).length
        && !(Array.isArray(n.attachments) ? n.attachments : []).filter(x => x && x.url).length);
      if (empty) return toast('当前没有公告', 'info');
      renderNoticeModal(n);
    } catch (e) {
      toast('公告加载失败：' + (e.message || '网络异常'), 'error');
    }
  }

  // 图片灯箱预览（点击遮罩关闭）
  function previewNoticeImage(url) {
    if (!url) return;
    const ov = document.createElement('div');
    ov.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.85);z-index:9999;display:flex;align-items:center;justify-content:center;cursor:zoom-out;';
    ov.innerHTML = `<img src="${escapeHtml(url)}" alt="预览" style="max-width:94vw;max-height:94vh;object-fit:contain;border-radius:8px;">`;
    ov.addEventListener('click', () => { try { document.body.removeChild(ov); } catch (e) { /* already removed */ } });
    document.body.appendChild(ov);
  }

  // 附件预览（不下载）：PDF 直接在弹窗内嵌预览；图片走灯箱；其余格式浏览器无法内嵌，新标签页打开预览
  function previewNoticeFile(idx) {
    const f = noticeFileList[idx];
    if (!f || !f.url) return;
    const s = String(f.name || '') + ' ' + String(f.mime || '');
    if (/^image\//i.test(String(f.mime || '')) || /\.(png|jpe?g|gif|webp|bmp)$/i.test(String(f.name || ''))) {
      return previewNoticeImage(f.url);
    }
    if (/pdf/i.test(s)) {
      const ov = document.createElement('div');
      ov.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.82);z-index:9999;display:flex;flex-direction:column;';
      ov.innerHTML =
        `<div style="display:flex;align-items:center;gap:12px;padding:10px 14px;background:var(--color-bg-2,#1e2330);">` +
          `<span style="flex:1;font-size:14px;font-weight:600;color:var(--color-text,#eee);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">📕 ${escapeHtml(f.name || 'PDF 预览')}</span>` +
          `<button id="noticePdfClose" style="padding:6px 18px;border:none;border-radius:8px;background:var(--color-gold,#f0b90b);color:#111;font-weight:700;cursor:pointer;">关闭预览</button>` +
        `</div>` +
        `<iframe src="${escapeHtml(f.url)}" style="flex:1;width:100%;border:none;background:#fff;"></iframe>`;
      ov.addEventListener('click', (ev) => { if (ev.target === ov) { try { document.body.removeChild(ov); } catch (e) { /* removed */ } } });
      document.body.appendChild(ov);
      const btn = ov.querySelector('#noticePdfClose');
      if (btn) btn.addEventListener('click', () => { try { document.body.removeChild(ov); } catch (e) { /* removed */ } });
      return;
    }
    // Word/Excel 等浏览器无法内嵌渲染：新标签页打开（交由浏览器/系统预览，不做强制下载）
    try { window.open(f.url, '_blank', 'noopener'); } catch (e) { /* 弹窗被拦截时忽略 */ }
  }

  // 初始化 =======

  function init() {
    // 先拉取俱乐部名称，保证登录页顶部与标题显示真实名称
    loadClubName();
    // 拉取短信/邮件服务可用性：未就绪时注册不强制对应验证码，并在界面上明确提示
    loadAuthConfig();

    const route = parseRoutePath();

    // 底部导航 tab 点击 → 独立 URL（/<账号>/<tab>）
    document.querySelectorAll('#tabbar .tab').forEach(el => {
      el.addEventListener('click', () => {
        if (!user) return;
        navToApp(el.dataset.tab);
      });
    });

    // 俱乐部名称 + 自定义 Logo + 选手风采开关：未登录也要拉（登录页品牌位），登录后再拉一次也无妨
    loadClubName();

    // 读取 URL 参数：扫码直达（?login=xxx）或扫码注册（?mode=register）
    const params = new URLSearchParams(location.search);
    const loginId = params.get('login');
    const mode = params.get('mode');
    if (loginId) {
      pendingLoginId = loginId;
      history.replaceState(null, '', location.pathname); // 清理 URL，避免刷新重复确认
    }

    if (token) {
      api('/api/me?token=' + encodeURIComponent(token))
        .then(data => {
          user = data.user;
          renderHeader();
          if (pendingLoginId) confirmPendingQR(); // 已登录 + 扫码直达 → 直接确认
          // 按路由落地：账号域页面进对应 tab；登录页 / 根路径进用户中心赛事页（/game）
          if (route.kind === 'account') enterApp(route.tab, true);
          else enterApp('events', true); // 域名根路径 → 默认赛事页
          maybeShowNotice(); // 注册用户打开页面：全站通知弹窗（开关关闭则不弹）
        })
        .catch(() => {
          // token 失效则清除并回到登录页
          token = '';
          localStorage.removeItem(TOKEN_KEY);
          routeToLoginIfNeeded(route);
        });
    } else {
      routeToLoginIfNeeded(route);
      if (route.kind === 'auth') {
        if (route.auth === 'register') showView('register');
        else if (route.auth === 'qrlogin') showView('qrlogin');
        else if (route.auth === 'forgot') showView('forgot');
        else showView('login');
      } else if (mode === 'register') {
        showView('register');
      } else {
        showView('login');
      }
    }

    // 浏览器前进/后退：同步到对应 tab 或登录页
    window.addEventListener('popstate', onPopState);
  }

  function renderHeader() {
    if (user) {
      const imgAvatar = isSafeAvatarImg(user.avatar);
      const avatarText = user.avatar ? escapeHtml(user.avatar) : escapeHtml((user.nickname || '?').charAt(0));
      document.getElementById('pHeaderUser').innerHTML = `
        ${imgAvatar
          ? `<img class="p-avatar-img" src="${user.avatar}" alt="avatar">`
          : `<div class="p-avatar ${user.avatar ? 'p-avatar-emoji' : ''}">${avatarText}</div>`}
        <span>${escapeHtml(user.nickname)}</span>`;
    } else {
      document.getElementById('pHeaderUser').textContent = '';
    }
  }

  function copyInvite(code) {
    try {
      const ta = document.createElement('textarea');
      ta.value = code || '';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      toast('邀请码已复制：' + (code || ''), 'success');
    } catch (e) { toast('复制失败，请手动复制', 'error'); }
  }

  // ===== 验证渠道可用性（短信 / 邮件）=====
  // 未就绪时不强制验证码（服务端同样放宽），界面上给出明确提示，避免「点了才报错」
  let authCfg = { smsReady: false, emailReady: false };
  let legalCache = null;        // /api/legal 缓存（用户服务协议 + 隐私政策）
  let phoneChangeTicket = null; // 换手机号第一步签发的身份票据
  let phoneIdentityVia = '';    // 第一步使用的验证渠道：phone | email

  async function loadAuthConfig() {
    try {
      const cfg = await api('/api/config');
      // smsReady 字段名保留（下游多处引用），取值改按后台「手机验证码登录/注册/找回」总开关
      authCfg = { smsReady: !!(cfg && cfg.phoneAuth), emailReady: !!(cfg && cfg.emailReady) };
      window.__rechargeOn = !!(cfg && cfg.recharge);   // 充值入口开关（后台「充值/支付」）
    } catch (e) { /* 取不到配置时按「都未就绪」处理，不阻断注册 */ }
    applyChannelAvailability();
  }

  function applyChannelAvailability() {
    const mark = (rowId, tipId, ready, onTip, offTip) => {
      const row = document.getElementById(rowId);
      if (row) {
        row.classList.toggle('channel-off', !ready);
        const btn = row.querySelector('button');
        if (btn) btn.disabled = !ready;
      }
      const tip = document.getElementById(tipId);
      if (tip) tip.textContent = ready ? onTip : offTip;
    };
    mark('reg_phonecode_row', 'reg_phone_tip', authCfg.smsReady, '需完成手机验证码校验', '当前未启用短信服务，手机号仍需填写，验证码可留空');
    mark('reg_emailcode_row', 'reg_email_tip', authCfg.emailReady, '需完成邮箱验证码校验', '当前未启用邮件服务，邮箱仍需填写，验证码可留空');
    // 手机验证码登录入口：三个登录视图的「手机验证码」页签统一按短信服务是否就绪显隐
    for (const id of ['login_phone_entry', 'login_phone_entry2', 'login_phone_entry3']) {
      const el = document.getElementById(id);
      if (el) el.style.display = authCfg.smsReady ? '' : 'none';
    }
    // 找回密码渠道按钮：按各渠道是否就绪显隐；邮箱不可用但短信可用时默认切到手机
    const fcEmail = document.getElementById('fp_channel_email');
    const fcPhone = document.getElementById('fp_channel_phone');
    if (fcEmail) fcEmail.style.display = authCfg.emailReady ? '' : 'none';
    if (fcPhone) fcPhone.style.display = authCfg.smsReady ? '' : 'none';
    if (!authCfg.emailReady && authCfg.smsReady) setForgotChannel('phone');
  }

  // ===== 用户服务协议 / 隐私政策 =====
  async function showLegalModal(kind) {
    const key = kind === 'privacy' ? 'privacy' : 'agreement';
    if (!legalCache) {
      try { legalCache = await api('/api/legal'); }
      catch (e) { return toast('协议加载失败，请稍后重试', 'error'); }
    }
    const doc = legalCache[key] || {};
    const secs = (doc.sections || []).map((s, i) => `
      <div class="legal-sec">
        <div class="legal-h">${i + 1}. ${escapeHtml(s.t || '')}</div>
        ${(s.ps || []).map(p => `<div class="legal-p">${escapeHtml(p)}</div>`).join('')}
      </div>`).join('');
    showModal(doc.title || '法律条款', `
      <div class="legal-meta">生效日期：${escapeHtml(doc.updatedAt || '')}</div>
      <div class="legal-body">${secs}</div>`);
  }

  // ===== 账号名：注册时留空自动生成，登录后可自行修改 —— 仅一次 =====
  function showRenameUsernameModal() {
    const u = user || {};
    if (u.usernameChanged) return toast('账号名仅可修改一次，当前已修改过', 'warning');
    showModal('修改账号名（仅一次）', `
      <p class="modal-tip">账号名用于登录，为 3-20 位字母/数字/符号（不含中文），全局唯一。<b style="color:#e67e22;">仅可修改一次</b>，请谨慎填写。</p>
      <label class="form-label">当前账号名</label>
      <input class="input" value="${escapeAttr(u.username || '')}" disabled>
      <label class="form-label" style="margin-top:8px;">新账号名</label>
      <input class="input" id="rn_username" maxlength="20" placeholder="3-20 位字母/数字/符号" autocomplete="off">
      <div class="code-hint" id="rn_hint"></div>`,
      `<button class="btn btn-primary btn-block" onclick="PlayerApp.submitRenameUsername()">确认修改</button>`);
  }

  async function submitRenameUsername() {
    const v = ((document.getElementById('rn_username') || {}).value || '').trim();
    if (!/^[A-Za-z0-9_.\-!#$%^&*+=]{3,20}$/.test(v)) return toast('账号名需 3-20 位字母/数字/符号（不含中文）', 'error');
    try {
      const data = await api('/api/me/rename-username', { method: 'POST', body: JSON.stringify({ token, username: v }) });
      user = data.user;
      closeModal();
      toast('账号名已修改，下次请用新账号名登录', 'success');
      renderMine();
    } catch (e) { setCodeHint('rn_hint', e.message, 'error'); toast(e.message, 'error'); }
  }

  // ===== 手机号：绑定 / 更换（两步验证；与邮箱一致，且可用已绑定邮箱验证身份）=====
  function phoneRowHtml() {
    const u = user || {};
    if (!u.phone) return '';
    return `<div style="display:flex;align-items:center;gap:8px;padding:10px 12px;margin-top:8px;background:var(--color-bg-soft);border-radius:8px;font-size:13px;">
      <span>📱</span>
      <span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">已绑定手机：<b>${escapeHtml(u.phone)}</b> ${u.phoneVerified ? '<span style="color:#2ecc71;">✓已验证</span>' : '<span style="color:#e67e22;">未验证</span>'}</span>
      <button class="btn btn-sm" onclick="PlayerApp.showBindPhoneModal()">更换</button>
    </div>`;
  }

  async function showBindPhoneModal() {
    const u = user || {};
    phoneChangeTicket = null;
    if (!u.phone) {
      showModal('绑定手机号', `
        <p class="modal-tip">用于手机验证码登录、找回密码与重要短信通知。您也可以随时用<b>已绑定邮箱</b>完成身份验证。</p>
        <label class="form-label">手机号</label>
        <input class="input" id="bp_phone" type="tel" maxlength="11" placeholder="11 位手机号">
        <label class="form-label" style="margin-top:8px;">手机验证码</label>
        <div class="code-row">
          <input class="input" id="bp_code" maxlength="6" placeholder="手机收到的验证码" autocomplete="one-time-code">
          <button class="btn btn-outline btn-code" type="button" onclick="PlayerApp.sendBindPhoneCode()">获取验证码</button>
        </div>
        <div class="code-hint" id="bp_hint"></div>`,
        `<button class="btn btn-primary btn-block" onclick="PlayerApp.submitBindPhone()">确认绑定</button>`);
      return;
    }
    // 已绑定 → 两步：先验证身份（当前手机号 或 已绑定邮箱，二选一，与更换邮箱流程完全一致）
    const viaEmail = !!u.email;
    phoneIdentityVia = 'phone';
    showModal('更换手机号（1/2）· 身份验证', `
      <p class="modal-tip">为保护账号安全，更换手机号需先验证身份（可用<b>当前手机号</b>或<b>已绑定邮箱</b>），通过后再填写新手机号。</p>
      <div class="field-tip" style="margin:0 0 10px;">当前绑定：<b style="color:var(--color-text);">${escapeHtml(u.phone)}</b></div>
      <label class="form-label">验证方式</label>
      <div class="via-chips" id="bp_via_box">
        <div class="via-chip on" data-via="phone" onclick="PlayerApp.setPhoneVia('phone')">当前手机号</div>
        ${viaEmail ? `<div class="via-chip" data-via="email" onclick="PlayerApp.setPhoneVia('email')">已绑定邮箱</div>` : ''}
      </div>
      <div id="bp_via_tip" class="field-tip">验证码将发送到当前手机号 ${escapeHtml(u.phone)}</div>
      <div class="code-row" style="margin-top:8px;">
        <input class="input" id="bp_idcode" maxlength="6" placeholder="当前手机号收到的验证码" autocomplete="one-time-code">
        <button class="btn btn-outline btn-code" type="button" onclick="PlayerApp.sendPhoneIdentityCode()">获取验证码</button>
      </div>
      <div class="code-hint" id="bp_hint"></div>`,
      `<button class="btn btn-primary btn-block" onclick="PlayerApp.verifyPhoneIdentity()">验证身份，下一步</button>`);
  }

  // 验证方式切换（phone | email）：点胶囊即切，同步提示与验证码框占位文案
  function setPhoneVia(via) {
    const v = via === 'email' ? 'email' : 'phone';
    const u = user || {};
    if (v === 'email' && !u.email) return toast('当前未绑定邮箱', 'warning');
    if (v === 'phone' && !u.phone) return toast('当前未绑定手机号', 'warning');
    phoneIdentityVia = v;
    markViaChip('bp_via_box', v);
    const tip = document.getElementById('bp_via_tip');
    if (tip) tip.textContent = v === 'email'
      ? '验证码将发送到已绑定邮箱 ' + (u.email || '')
      : '验证码将发送到当前手机号 ' + (u.phone || '');
    const code = document.getElementById('bp_idcode');
    if (code) code.placeholder = v === 'email' ? '邮箱收到的验证码' : '当前手机号收到的验证码';
  }

  async function sendPhoneIdentityCode() {
    const via = phoneIdentityVia === 'email' ? 'email' : 'phone';
    const u = user || {};
    try {
      if (via === 'email') {
        await api('/api/email/send-code', { method: 'POST', body: JSON.stringify({ token, email: u.email, purpose: 'verify-for-phone' }) });
        toast('验证码已发送到邮箱，请查收', 'success');
      } else {
        await api('/api/phone/send-code', { method: 'POST', body: JSON.stringify({ token, phone: u.phone, purpose: 'bind-old' }) });
        toast('验证码已发送到手机，请查收', 'success');
      }
      const el = document.getElementById('bp_idcode');
      const btn = el && el.parentElement ? el.parentElement.querySelector('button') : null;
      if (btn) startCodeCountdownBtn(btn);
    } catch (e) { toast(e.message, 'error'); }
  }

  async function verifyPhoneIdentity() {
    const via = phoneIdentityVia === 'email' ? 'email' : 'phone';
    const code = ((document.getElementById('bp_idcode') || {}).value || '').trim();
    if (!code) return toast(via === 'email' ? '请输入邮箱收到的验证码' : '请输入手机收到的验证码', 'error');
    try {
      const r = await api('/api/me/verify-identity', { method: 'POST', body: JSON.stringify({ token, target: 'phone', via, code }) });
      phoneChangeTicket = r.changeTicket;
      phoneIdentityVia = via;
      toast('身份验证通过，请填写新手机号', 'success');
      const u = user || {};
      showModal('更换手机号（2/2）· 填写新手机号', `
        <p class="modal-tip">身份已验证 <span style="color:var(--color-green);">✓</span>（用${phoneIdentityVia === 'email' ? '已绑定邮箱' : '当前手机号'}验证）</p>
        <label class="form-label">新手机号</label>
        <input class="input" id="bp_phone" type="tel" maxlength="11" placeholder="输入新的 11 位手机号">
        <label class="form-label" style="margin-top:8px;">新手机号收到的验证码</label>
        <div class="code-row">
          <input class="input" id="bp_code" maxlength="6" placeholder="新手机号收到的验证码" autocomplete="one-time-code">
          <button class="btn btn-outline btn-code" type="button" onclick="PlayerApp.sendBindPhoneCode()">获取验证码</button>
        </div>
        <div class="code-hint" id="bp_hint"></div>
        <p class="modal-tip" style="margin-top:10px;">更换成功后，原手机号会收到变更提醒短信（若已绑定邮箱，也会收到提醒邮件）。</p>
        <button class="btn btn-warning" style="margin-top:8px;" onclick="PlayerApp.doUnbindPhone()">解绑当前手机号</button>`,
        `<button class="btn btn-primary btn-block" onclick="PlayerApp.submitBindPhone()">确认更换</button>`);
    } catch (e) { setCodeHint('bp_hint', e.message, 'error'); toast(e.message, 'error'); }
  }

  async function sendBindPhoneCode() {
    const phone = ((document.getElementById('bp_phone') || {}).value || '').trim();
    if (!/^1\d{10}$/.test(phone)) return toast('请输入正确的 11 位手机号', 'error');
    try {
      await api('/api/phone/send-code', { method: 'POST', body: JSON.stringify({ token, phone, purpose: 'bind' }) });
      toast('验证码已发送到手机，请查收', 'success');
      const el = document.getElementById('bp_code');
      const btn = el && el.parentElement ? el.parentElement.querySelector('button') : null;
      if (btn) startCodeCountdownBtn(btn);
    } catch (e) { toast(e.message, 'error'); }
  }

  async function submitBindPhone() {
    const phone = ((document.getElementById('bp_phone') || {}).value || '').trim();
    const code = ((document.getElementById('bp_code') || {}).value || '').trim();
    if (!/^1\d{10}$/.test(phone)) return toast('请输入正确的 11 位手机号', 'error');
    if (!code) return toast('请输入手机验证码', 'error');
    try {
      const payload = { token, phone, code };
      if (phoneChangeTicket) payload.changeTicket = phoneChangeTicket;
      const data = await api('/api/me/bind-phone', { method: 'POST', body: JSON.stringify(payload) });
      user = data.user;
      phoneChangeTicket = null;
      closeModal();
      toast('手机号已更新', 'success');
      renderMine();
    } catch (e) { setCodeHint('bp_hint', e.message, 'error'); toast(e.message, 'error'); }
  }

  async function doUnbindPhone() {
    const u = user || {};
    if (!u.phone) return toast('当前未绑定手机号', 'warning');
    if (!u.email) return toast('解绑手机号后将没有任何验证方式，请先绑定邮箱', 'warning');
    try {
      const payload = { token, phone: u.phone };
      if (phoneChangeTicket) payload.changeTicket = phoneChangeTicket;
      else return toast('请先完成身份验证', 'error');
      await api('/api/me/unbind-phone', { method: 'POST', body: JSON.stringify(payload) });
      user = (await api('/api/me?token=' + encodeURIComponent(token))).user;
      phoneChangeTicket = null;
      closeModal();
      toast('手机号已解绑', 'success');
      renderMine();
    } catch (e) { toast(e.message, 'error'); }
  }

  // 按钮倒计时（传入按钮元素）
  function startCodeCountdownBtn(btn) {
    if (!btn) return;
    const key = '_btn_' + (btn.id || Math.random());
    if (_codeTimers[key]) clearInterval(_codeTimers[key]);
    let left = 60;
    btn.disabled = true;
    btn.textContent = left + ' 秒后重试';
    _codeTimers[key] = setInterval(function () {
      left--;
      if (left <= 0) {
        clearInterval(_codeTimers[key]);
        _codeTimers[key] = null;
        btn.disabled = false;
        btn.textContent = '获取验证码';
      } else {
        btn.textContent = left + ' 秒后重试';
      }
    }, 1000);
  }
  // ===== 手机验证码：注册 / 登录 / 找回密码 =====
  async function sendRegPhoneCode() {
    const phone = ((document.getElementById('reg_phone') || {}).value || '').trim();
    if (!/^1\d{10}$/.test(phone)) { setCodeHint('reg_phone_hint', '请输入正确的 11 位手机号', 'error'); return toast('请输入正确的 11 位手机号', 'error'); }
    try {
      await api('/api/phone/send-code', { method: 'POST', body: JSON.stringify({ phone, purpose: 'register' }) });
      setCodeHint('reg_phone_hint', '验证码已发送到手机 ' + phone + '，请查收', 'success');
      toast('验证码已发送到手机，请查收', 'success');
      startCodeCountdown('reg_sendphone');
    } catch (e) {
      setCodeHint('reg_phone_hint', e.message, 'error');
      toast(e.message, 'error');
    }
  }

  async function sendLoginPhoneCode() {
    const phone = ((document.getElementById('lp_phone') || {}).value || '').trim();
    if (!/^1\d{10}$/.test(phone)) { setCodeHint('lp_hint', '请输入正确的 11 位手机号', 'error'); return toast('请输入正确的 11 位手机号', 'error'); }
    try {
      await api('/api/phone/send-code', { method: 'POST', body: JSON.stringify({ phone, purpose: 'login' }) });
      setCodeHint('lp_hint', '验证码已发送到手机 ' + phone + '，请查收', 'success');
      toast('验证码已发送到手机，请查收', 'success');
      startCodeCountdown('lp_sendcode');
    } catch (e) {
      setCodeHint('lp_hint', e.message, 'error');
      toast(e.message, 'error');
    }
  }

  async function doLoginPhoneCode() {
    const phone = ((document.getElementById('lp_phone') || {}).value || '').trim();
    const code = ((document.getElementById('lp_code') || {}).value || '').trim();
    if (!/^1\d{10}$/.test(phone)) return toast('请输入正确的 11 位手机号', 'error');
    if (!code) return toast('请输入手机验证码', 'error');
    try {
      const data = await api('/api/login-phone-code', { method: 'POST', body: JSON.stringify({ phone, code }) });
      token = data.token;
      user = data.user;
      localStorage.setItem(TOKEN_KEY, token);
      await confirmPendingQR();
      toast('登录成功', 'success');
      enterApp(resolveNextTab(), true);
      maybeShowNotice();
    } catch (e) { toast(e.message, 'error'); }
  }

  // 找回密码：邮箱 / 手机 两个渠道切换
  function setForgotChannel(ch) {
    // 渠道不可用时强制回退到邮箱，避免切到无服务的一侧
    if (ch === 'phone' && !authCfg.smsReady) ch = 'email';
    if (ch === 'email' && !authCfg.emailReady && authCfg.smsReady) ch = 'phone';
    const isPhone = ch === 'phone';
    const eb = document.getElementById('fp_channel_email');
    const pb = document.getElementById('fp_channel_phone');
    if (eb) eb.classList.toggle('active', !isPhone);
    if (pb) pb.classList.toggle('active', isPhone);
    const er = document.getElementById('fp_email_row');
    const pr = document.getElementById('fp_phone_row');
    if (er) er.style.display = isPhone ? 'none' : '';
    if (pr) pr.style.display = isPhone ? '' : 'none';
    setCodeHint('fp_hint', '', '');
  }

  async function sendResetCodeAny() {
    const isPhone = !!(document.getElementById('fp_phone_row') && document.getElementById('fp_phone_row').style.display !== 'none');
    if (isPhone) {
      const phone = ((document.getElementById('fp_phone') || {}).value || '').trim();
      if (!/^1\d{10}$/.test(phone)) { setCodeHint('fp_hint', '请输入正确的 11 位手机号', 'error'); return toast('请输入正确的 11 位手机号', 'error'); }
      try {
        await api('/api/phone/send-code', { method: 'POST', body: JSON.stringify({ phone, purpose: 'reset' }) });
        setCodeHint('fp_hint', '验证码已发送到手机 ' + phone + '，请查收', 'success');
        toast('验证码已发送到手机，请查收', 'success');
        startCodeCountdown('fp_sendcode');
      } catch (e) { setCodeHint('fp_hint', e.message, 'error'); toast(e.message, 'error'); }
      return;
    }
    await sendCodeFlow({
      email: (document.getElementById('fp_email') || {}).value,
      purpose: 'reset', btnId: 'fp_sendcode', hintId: 'fp_hint',
    });
  }

  document.addEventListener('DOMContentLoaded', init);

  // 密码框小眼睛：切换明文/掩码（👁 可点开查看，🙈 当前明文）
  function togglePw(id, btn) {
    const el = document.getElementById(id);
    if (!el) return;
    if (el.type === 'password') { el.type = 'text'; if (btn) btn.textContent = '\u{1F648}'; }
    else { el.type = 'password'; if (btn) btn.textContent = '\u{1F441}'; }
  }

  // 风采视频全屏（点击视频右下角按钮）：进入原生全屏，可随时退出
  function videoFs(btn) {
    const box = btn && btn.parentElement;
    const v = box && box.querySelector('video');
    if (!v) return;
    if (v.requestFullscreen) { v.requestFullscreen().catch(() => {}); }
    else if (v.webkitRequestFullscreen) { v.webkitRequestFullscreen(); }
    else if (v.webkitEnterFullscreen) { v.webkitEnterFullscreen(); } // iOS Safari
    else { try { v.play(); } catch (e) {} }
  }
  return {
    videoFs,
    showView,
    goAuth,
    doLogin,
    sendLoginEmailCode,
    doLoginEmailCode,
    doRegister,
    doLogout,
    refreshQRLogin,
    switchTab,
    onRankYearChange,
    onRankSeasonChange,
    setRankBoard,
    rankLoadMore,
    syncPaySelection,
    onHistYearChange,
    onHistSeasonChange,
    previewNoticeImage,
    previewNoticeFile,
    showSignupModal,
    doSignup,
    doWithdraw,
    confirmWithdraw,
    doRebuy,
    confirmRebuy,
    doAddon,
    confirmAddon,
    showExchangeModal,
    confirmExchange,
    onExchangeStoreChange,
    onStoreSwitch,
    showStorePicker,
    pickStore,
    showRechargeModal,
    submitRecharge,
    mockPayRecharge,
    cancelRecharge,
    showEditProfileModal,
    showNoticeModal,
    selectAvatar,
    handleAvatarFile,
    pickAvatarFile,
    clearAvatar,
    confirmEditProfile,
    showPlayerProfile,
    showTierGuide,
    showHistoryDetail,
    showTournamentDetail,
    toggleMyTransactions,
    toggleMyInvitations,
    showChangePasswordModal,
    submitChangePassword,
    copyInvite,
    closeModal,
    sendRegCode,
    sendResetCode,
    doResetPassword,
    showEmailSettingsModal,
    showAccountSettingsModal,
    setGo,
    submitEmailSettings,
    showBindEmailModal,
    sendBindEmailCode,
    doBindEmail,
    sendCurrentEmailCode,
    setEmailVia,
    sendEmailIdentityCode,
    verifyCurrentEmail,
    sendNewEmailCode,
    doChangeEmail,
    doUnbindEmail,
    sendRegPhoneCode,
    sendLoginPhoneCode,
    doLoginPhoneCode,
    setForgotChannel,
    sendResetCodeAny,
    showLegalModal,
    showRenameUsernameModal,
    submitRenameUsername,
    showBindPhoneModal,
    setPhoneVia,
    sendPhoneIdentityCode,
    verifyPhoneIdentity,
    sendBindPhoneCode,
    submitBindPhone,
    doUnbindPhone,
    togglePw,
  };
})();

// 显式挂到 window——内联 onclick 依赖全局查找，
// 显式挂载可避免脚本作用域变动导致的「按钮点了没反应」。
if (typeof window !== 'undefined') window.PlayerApp = PlayerApp;
