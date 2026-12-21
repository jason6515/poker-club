/**
 * 管理后台逻辑
 * 处理赛事管理、选手管理、会员管理、盲注配置、奖励圈、免票白名单等功能
 */

const MAX_TABLE_SIZE_DEFAULT = 9;

// value 与 screen.js 的 playDing / playBell / playBeep / playChime / playDingdong / playAlarm / playMarimba / playCoo / playSiren 一一对应，改这里需同步改那里。
const SOUND_TYPE_OPTIONS = [
  ['ding', '🔔 叮叮叮（三声急促）'],
  ['bell', '🛎 铃铛（清脆余韵）'],
  ['beep', '📟 滴滴（两声短促）'],
  ['chime', '🔕 钟声（悠扬下行）'],
  ['dingdong', '🔔 叮咚（门铃双音）'],
  ['alarm', '🚨 警报（双音急促）'],
  ['marimba', '🎵 木琴（上行三音）'],
  ['coo', '🐦 布谷（哨音两声）'],
  ['siren', '🚓 警笛（扫频起伏）'],
];

// 赛事报名门票数：所有类型都允许 0（0 = 免费报名）；邀请赛/月赛/冠军赛另有各自硬门槛
function entryTicketsOf(t) {
  const raw = t && t.entryTickets;
  if (raw === undefined || raw === null || raw === '') return 1;   // 老数据缺字段仍按 1 张
  return Math.max(0, parseInt(raw, 10) || 0);
}
// 展示用口径：0 张显示「免门票」，避免出现「需 0 张门票」
function entryTicketsLabel(t) {
  const n = entryTicketsOf(t);
  return n > 0 ? n + ' 张门票' : '免门票';
}
// 报名条件：只列实际需要的票种，不写「并扣」等多余解释（与选手端同一口径）
function entryBoxesOf(t) {
  const n = entryTicketsOf(t);
  const boxes = [];
  if (t && t.type === 'monthly') boxes.push({ name: '月票', num: '1' });
  else if (t && t.type === 'champion') boxes.push({ name: '冠军卡', num: '1' });
  else if (t && t.type === 'invitational') boxes.push({ name: '邀请函', num: '1' });
  if (n > 0) boxes.push({ name: '门票', num: String(n) });
  if (!boxes.length) boxes.push({ name: '免费', num: '报名' });
  return boxes;
}
function entryReqLabel(t) {
  return entryBoxesOf(t).map(b => b.name + (b.name === '免费' ? '' : ' ' + b.num + '张')).join(' + ');
}

// 赛事类型中文标签（管理端卡片/当前比赛页使用）
const ADMIN_TOURNAMENT_TYPE_LABELS = {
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

// 当前页面状态
let currentPage = 'dashboard';
let currentTournamentId = null;
let playerSearchQuery = '';
let lastAutoAdvanceLevel = -1;
let lastAutoAdvanceBreak = false;

// WS 地址自动推导（Store.deriveSyncServer）：空值/127.0.0.1/localhost 均按当前页面 host 推导，避免局域网访问回连 127.0.0.1
function deriveSyncServer(stored) {
  return Store.deriveSyncServer(stored);
}

// 管理员登录门禁 =======
const ADMIN_TOKEN_KEY = 'poker_admin_token';
// 恢复备份进行中：此时备份里的 API Key 已生效，页面手里的旧 Key 会短暂 401。
// 这期间不要清登录态 / 不要弹回登录层 —— 否则「保留当前管理员登录」就白做了。
let __restoreInFlight = false;

// 验证码登录前端状态（必须在任何引用之前声明 —— 曾因漏声明导致提交 handler
// 抛 ReferenceError 被 async listener 静默吞掉，表现为「创建并进入/登录点了没反应」）
let adminLoginMode = 'password';   // 'password' | 'code'
let adminCodeVia = 'email';        // 'email' | 'phone'
let adminLoginEmailReady = false;  // /api/config emailReady
let adminLoginSmsReady = false;    // /api/config smsReady

// 登录 / 初始化表单提交
function bindAdminLoginForm() {
  const form = document.getElementById('adminLoginForm');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (adminLoginMode === 'code') { await doAdminLoginCode(); return; }
    const username = document.getElementById('adminUsername').value.trim();
    const password = document.getElementById('adminPassword').value;
    const phone = (document.getElementById('adminPhone').value || '').trim();
    const errEl = document.getElementById('adminLoginError');
    const btn = document.getElementById('adminLoginBtn');
    const isSetup = btn.dataset.mode === 'setup';
    if (!username) return errEl.textContent = '请输入用户名或绑定手机号';
    if (password.length < 6) return errEl.textContent = '密码至少 6 位';
    if (isSetup && phone && !/^\d{11}$/.test(phone)) return errEl.textContent = '绑定手机号需为 11 位数字';
    errEl.textContent = '';
    btn.disabled = true;
    const oldText = btn.textContent;
    btn.textContent = '请稍候...';
    try {
      const body = isSetup ? { username, password, phone } : { username, password };
      const r = isSetup
        ? await adminApi('/api/admin/setup', { method: 'POST', body: JSON.stringify(body) })
        : await adminApi('/api/admin/login', { method: 'POST', body: JSON.stringify(body) });
      localStorage.setItem(ADMIN_TOKEN_KEY, r.token);
      // 登录响应已带管理员身份，立即落定：保证登录后任何操作（开赛 / 删除比赛等）的日志都能记录真实操作人
      applyAdminIdentity(r);
      enterAdmin();
    } catch (e) {
      errEl.textContent = e.message || '登录失败';
    } finally {
      btn.disabled = false;
      btn.textContent = oldText;
    }
  });
}

// 显示"登录"模式
function showLoginForm() {
  __realtimePaused = true; // 未登录/会话失效：停掉一切广播与定时刷新，登录层不会「看起来一直在刷新」
  document.getElementById('adminLoginTitle').textContent = '管理员登录';
  const subEl = document.getElementById('adminLoginSub');
  if (subEl && subEl.dataset.serverName !== '1') subEl.textContent = '智竞赛事管理系统';
  document.getElementById('adminLoginBtn').textContent = '登 录';
  document.getElementById('adminLoginBtn').dataset.mode = 'login';
  document.getElementById('adminPhoneGroup').style.display = 'none';
  document.getElementById('adminLoginHint').innerHTML = '支持「用户名 / 绑定手机号 / 已验证邮箱 + 密码」登录';
  document.getElementById('adminLoginError').textContent = '';
  document.getElementById('adminLoginForm').style.display = '';
  // 重置为密码登录模式，并按服务端「邮件 / 短信」就绪状态决定是否展示「验证码登录」入口
  setAdminLoginMode('password');
  refreshAdminLoginModeBox().catch(() => {});
}

// 会话失效：就地切回登录层（不刷新页面；后台请求 401 不得把浏览器刷个不停）
// 关键：同时断开实时同步并停掉全部后台定时器 —— 否则「登录层已经出现，但后台还在不停
// 拉数据/重渲染」，观感就是「登录页一直在刷新」。
function showLoginOverlaySafely() {
  try { if (typeof stopTxAutoRefresh === 'function') stopTxAutoRefresh(); } catch (e) { /* ignore */ }
  try { if (typeof SyncManager !== 'undefined' && SyncManager.disconnectWS) SyncManager.disconnectWS(); } catch (e) { /* ignore */ }
  __realtimePaused = true;   // 列表刷新/广播刷新一并停摆（见会判断该标记）
  const overlay = document.getElementById('adminLoginOverlay');
  const layout = document.getElementById('adminLayout');
  if (layout) layout.style.display = 'none';
  if (overlay) overlay.style.display = 'flex';
  try { showLoginForm(); } catch (e) { /* 登录表单未就绪时忽略 */ }
  const errEl = document.getElementById('adminLoginError');
  if (errEl) errEl.textContent = '登录已失效，请重新登录';
}

// ===== 前端版本自检 =====
// 目的：服务器换了新前端后，已经开着的旧标签页能自己发现「有新版本」，而不是靠用户反复刷新。
// 规则：只提示、绝不自动刷新整页（自动刷新正是「页面一直在刷新」的元凶）。
const FRONT_BUILD = (typeof window !== 'undefined' && window.__POKER_BUILD__) || '';
const BUILD_TEXT = FRONT_BUILD ? '前端版本 ' + FRONT_BUILD : '';
function showUpdateBanner(serverBuild) {
  if (document.getElementById('feUpdateBar')) return;
  const bar = document.createElement('div');
  bar.id = 'feUpdateBar';
  bar.className = 'fe-update-bar';
  bar.innerHTML = '<span>&#128259; 检测到新版本前端（' + escapeHtml(String(serverBuild || '')) +
    '），当前页面为 ' + escapeHtml(FRONT_BUILD || '未知') + '</span>' +
    '<button class="btn btn-sm btn-gold" id="feUpdateBtn">立即更新</button>';
  document.body.appendChild(bar);
  const btn = document.getElementById('feUpdateBtn');
  if (btn) btn.onclick = reloadNow; // 用户主动点击才刷新（同一出口，便于审计）
}
async function checkFrontendVersion() {
  if (!FRONT_BUILD || document.hidden) return;
  try {
    // 用当前页地址探测构建指纹（管理后台已改为隐藏入口，写死 /index.html 会 404）
    const r = await fetch(location.origin + location.pathname, { method: 'HEAD', cache: 'no-store' });
    const srv = r.headers.get('X-Poker-Build') || '';
    if (srv && srv !== FRONT_BUILD) showUpdateBanner(srv);
  } catch (e) { /* 离线时忽略 */ }
}

// 显示"初始化管理员"模式（首次使用）
function showSetupForm() {
  document.getElementById('adminLoginTitle').textContent = '初始化管理员';
  const subEl = document.getElementById('adminLoginSub');
  if (subEl) subEl.textContent = '首次使用，请设置管理员账号';
  document.getElementById('adminLoginBtn').textContent = '创建并进入';
  document.getElementById('adminLoginBtn').dataset.mode = 'setup';
  document.getElementById('adminPhoneGroup').style.display = '';
  document.getElementById('adminPhone').value = '';
  document.getElementById('adminLoginHint').innerHTML = '设置后即可进入管理后台，该账号用于日常登录；绑定手机号后也可用「手机号 + 密码」登录；绑定并验证邮箱后也可用「邮箱 + 密码」登录';
  document.getElementById('adminLoginError').textContent = '';
  document.getElementById('adminLoginForm').style.display = '';
  // 初始化模式：尚无管理员，验证码登录无意义，隐藏入口
  const mBox = document.getElementById('adminLoginModeBox'); if (mBox) mBox.style.display = 'none';
  const cPanel = document.getElementById('adminCodePanel'); if (cPanel) cPanel.style.display = 'none';
}

// 退出登录
async function adminLogout() {
  try {
    await adminApi('/api/admin/logout', { method: 'POST' });
  } catch (e) { /* 服务器不可达也允许本地退出 */ }
  localStorage.removeItem(ADMIN_TOKEN_KEY);
  safeReload('退出登录');
}

// 校验登录状态，决定进入后台还是显示登录/初始化页
async function checkAdminAuth() {
  try {
    const status = await adminApi('/api/admin/status');
    if (status.configured) {
      const savedToken = localStorage.getItem(ADMIN_TOKEN_KEY);
      if (savedToken) {
        try {
          // 刷新页面后同样先落定身份，避免随后立刻操作时日志记成「未登录」
          const me = await adminApi('/api/admin/verify', { headers: { 'x-admin-token': savedToken } });
          applyAdminIdentity(me);
          return enterAdmin();
        } catch (e) { /* token 失效 → 显示登录页 */ }
      }
      showLoginForm();
    } else {
      showSetupForm();
    }
  } catch (e) {
    // 401/403 = 会话或接口密钥失效（例如刚恢复过备份、API Key 已变），不是网络故障：
    // 直接回到登录页即可。旧实现一律显示「无法连接服务器」，让人误以为服务挂了只能重启。
    if (e && (e.status === 401 || e.status === 403)) {
      localStorage.removeItem(ADMIN_TOKEN_KEY);
      showLoginForm();
      return;
    }
    // 服务器不可达：显示错误提示（本机需先运行 node server/sync-server.js）
    document.getElementById('adminLoginTitle').textContent = '无法连接服务器';
    const subEl = document.getElementById('adminLoginSub');
    if (subEl && subEl.dataset.serverName !== '1') subEl.textContent = '智竞赛事管理系统';
    document.getElementById('adminLoginForm').style.display = 'none';
    document.getElementById('adminLoginError').textContent = '请先在本机运行服务器：node server/sync-server.js，然后刷新本页';
  }
}

// ===== 管理员「验证码登录」（邮箱 / 手机，免密码）=====
// 与选手端「验证码登录」同体验：无需密码，凭已绑定渠道的验证码直接登录后台。
// 入口显隐规则：邮件 / 短信两个通道都不可用时，整块隐藏，界面与旧版（仅密码）一致。

// 切换「密码登录 / 验证码登录」大模式
function setAdminLoginMode(mode) {
  adminLoginMode = (mode === 'code') ? 'code' : 'password';
  const modeBox = document.getElementById('adminLoginModeBox');
  if (modeBox) modeBox.querySelectorAll('.via-chip').forEach(c => c.classList.toggle('on', c.dataset.mode === adminLoginMode));
  const pwPanel = document.getElementById('adminPwPanel');
  const codePanel = document.getElementById('adminCodePanel');
  if (pwPanel) pwPanel.style.display = (adminLoginMode === 'password') ? '' : 'none';
  if (codePanel) codePanel.style.display = (adminLoginMode === 'code') ? '' : 'none';
  const errEl = document.getElementById('adminLoginError');
  if (errEl) errEl.textContent = '';
  if (adminLoginMode === 'code') syncAdminCodeViaAvailability();
  // 切回密码时清空验证码区，避免残留
  if (adminLoginMode === 'password') {
    const codeEl = document.getElementById('adminLoginCode');
    const hintEl = document.getElementById('adminLoginCodeHint');
    if (codeEl) codeEl.value = '';
    if (hintEl) hintEl.textContent = '';
  }
}

// 切换验证码登录的「邮箱 / 手机」渠道
function setAdminCodeVia(via) {
  if (via === 'phone' && !adminLoginSmsReady) {
    setAdminLoginCodeErr('该手机号验证码通道未启用（短信验证码服务未就绪）');
    return;
  }
  if (via === 'email' && !adminLoginEmailReady) {
    setAdminLoginCodeErr('该邮箱验证码通道未启用（邮件服务未就绪）');
    return;
  }
  adminCodeVia = (via === 'phone') ? 'phone' : 'email';
  const viaBox = document.getElementById('adminCodeViaBox');
  if (viaBox) viaBox.querySelectorAll('.via-chip').forEach(c => c.classList.toggle('on', c.dataset.via === adminCodeVia));
  const label = document.getElementById('adminCodeAccountLabel');
  const input = document.getElementById('adminCodeAccount');
  if (label) label.textContent = (adminCodeVia === 'phone') ? '管理员手机号' : '管理员邮箱';
  if (input) input.placeholder = (adminCodeVia === 'phone') ? '管理员已绑定的手机号' : '管理员已绑定的邮箱';
  const tip = document.getElementById('adminCodeViaTip');
  if (tip) tip.textContent = '';
  setAdminLoginCodeErr('');
}

// 根据服务端「邮件 / 短信」就绪状态，决定是否展示「验证码登录」入口，并标灰不可用通道
async function refreshAdminLoginModeBox() {
  const box = document.getElementById('adminLoginModeBox');
  if (!box) return;
  try {
    // 用 adminApi（自动附带公网部署的 X-API-Key），否则生产环境带 key 时 /api/config 会被网关拒，入口整块隐藏
    const cfg = await adminApi('/api/config');
    adminLoginEmailReady = !!(cfg && cfg.emailReady);
    adminLoginSmsReady = !!(cfg && cfg.smsReady);
  } catch (e) {
    adminLoginEmailReady = false;
    adminLoginSmsReady = false;
  }
  if (!adminLoginEmailReady && !adminLoginSmsReady) {
    box.style.display = 'none'; // 两通道都不可用：整块隐藏，体验与旧版一致
    return;
  }
  box.style.display = '';
  syncAdminCodeViaAvailability();
}

// 标灰未就绪的 via chip；若当前选中通道不可用，自动切到可用通道
function syncAdminCodeViaAvailability() {
  const viaBox = document.getElementById('adminCodeViaBox');
  if (!viaBox) return;
  const emailChip = viaBox.querySelector('[data-via="email"]');
  const phoneChip = viaBox.querySelector('[data-via="phone"]');
  if (emailChip) {
    emailChip.classList.toggle('disabled', !adminLoginEmailReady);
    emailChip.style.opacity = adminLoginEmailReady ? '' : '0.45';
    emailChip.title = adminLoginEmailReady ? '' : '邮件服务未就绪，暂不可用';
  }
  if (phoneChip) {
    phoneChip.classList.toggle('disabled', !adminLoginSmsReady);
    phoneChip.style.opacity = adminLoginSmsReady ? '' : '0.45';
    phoneChip.title = adminLoginSmsReady ? '' : '短信验证码服务未就绪，暂不可用';
  }
  if (adminCodeVia === 'email' && !adminLoginEmailReady && adminLoginSmsReady) setAdminCodeVia('phone');
  else if (adminCodeVia === 'phone' && !adminLoginSmsReady && adminLoginEmailReady) setAdminCodeVia('email');
}

function setAdminLoginCodeErr(msg) {
  const errEl = document.getElementById('adminLoginError');
  if (errEl) errEl.textContent = msg || '';
}

// 发送验证码（邮箱 / 手机，purpose=admin-login）
async function sendAdminLoginCode() {
  const btn = document.getElementById('adminLoginCodeBtn');
  const accountEl = document.getElementById('adminCodeAccount');
  const account = (accountEl && accountEl.value || '').trim();
  const hint = document.getElementById('adminLoginCodeHint');
  const label = adminCodeVia === 'phone' ? '手机号' : '邮箱';
  setAdminLoginCodeErr('');
  if (hint) hint.textContent = '';
  if (!account) { setAdminLoginCodeErr(`请输入已绑定的管理员${label}`); return; }
  if (adminCodeVia === 'phone' && !/^\d{11}$/.test(account)) { setAdminLoginCodeErr('请输入正确的 11 位手机号'); return; }
  if (adminCodeVia === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(account)) { setAdminLoginCodeErr('请输入正确的邮箱地址'); return; }
  if (btn) btn.disabled = true;
  try {
    const path = adminCodeVia === 'phone' ? '/api/phone/send-code' : '/api/email/send-code';
    const body = adminCodeVia === 'phone' ? { phone: account, purpose: 'admin-login' } : { email: account, purpose: 'admin-login' };
    const r = await adminApi(path, { method: 'POST', body: JSON.stringify(body) });
    if (hint) hint.textContent = '验证码已发送至 ' + (r.masked || account) + (r.mock ? '（模拟模式，可在「系统设置」查看）' : '');
    startAdminCodeCountdown('adminLoginCodeBtn'); // 60s 倒计时（含重发禁用的还原）
  } catch (e) {
    setAdminLoginCodeErr(e.message || '发送失败');
    if (btn) btn.disabled = false;
  }
}

// 验证码登录：校验通过后写入 token 并进入后台
async function doAdminLoginCode() {
  const codeEl = document.getElementById('adminLoginCode');
  const accountEl = document.getElementById('adminCodeAccount');
  const code = (codeEl && codeEl.value || '').trim();
  const account = (accountEl && accountEl.value || '').trim();
  const errEl = document.getElementById('adminLoginError');
  const btn = document.getElementById('adminLoginBtn');
  const via = adminCodeVia;
  setAdminLoginCodeErr('');
  if (!account) { setAdminLoginCodeErr(`请输入已绑定的${via === 'phone' ? '手机号' : '邮箱'}`); return; }
  if (!code) { setAdminLoginCodeErr('请输入验证码'); return; }
  if (btn) { btn.disabled = true; }
  const oldText = btn ? btn.textContent : '';
  if (btn) btn.textContent = '登录中...';
  try {
    const r = await adminApi('/api/admin/login-code', { method: 'POST', body: JSON.stringify({ via, account, code }) });
    localStorage.setItem(ADMIN_TOKEN_KEY, r.token);
    applyAdminIdentity(r);
    enterAdmin();
  } catch (e) {
    setAdminLoginCodeErr(e.message || '验证码登录失败');
    if (btn) { btn.disabled = false; btn.textContent = oldText; }
  }
}

// 初始化（登录成功后进入后台） =======
function enterAdmin() {
  // 登录后清理 URL：/admin/login → /admin/（固定入口，登录页只是子路径）
  if (location.pathname.indexOf('/admin/login') === 0) {
    history.replaceState({}, '', '/admin/');
  }
  __realtimePaused = false; // 登录成功：恢复实时刷新
  // 立即解析当前管理员身份：保证「开始比赛 / 删除比赛」等操作日志记录到真实操作人（否则会写成「未登录」）
  refreshMyAdminIdentity();
  document.getElementById('adminLoginOverlay').style.display = 'none';
  document.getElementById('adminLayout').style.display = '';

  let settings = Store.getSettings();
  // 若用户未显式设置，自动使用当前页面 host 作为服务器地址，避免 localhost 连接失败
  const derived = deriveSyncServer(settings.syncServer);
  if (derived !== settings.syncServer) {
    Store.saveSettings({ ...settings, syncServer: derived });
    settings = Store.getSettings();
  }
  document.getElementById('clubName').textContent = settings.clubName || '智竞俱乐部';
  // 优先从服务器拉取最新俱乐部名称，避免本地缓存旧名；失败时回退本地缓存
  adminApi('/api/config')
    .then(cfg => {
      if (cfg && cfg.clubName) {
        const clubEl = document.getElementById('clubName');
        if (clubEl) clubEl.textContent = cfg.clubName;
        Store.saveSettings({ ...Store.getSettings(), clubName: cfg.clubName });
      }
    })
    .catch(() => {});

  currentTournamentId = Store.getActiveTournamentId();

  getCurrentAdminUsername().then(() => {
    const navSettings = document.getElementById('navSettings');
    if (navSettings) navSettings.style.display = isSuperAdminMe() ? '' : 'none';
    const navTx = document.getElementById('navTransactions');
    if (navTx) navTx.style.display = isSuperAdminMe() ? '' : 'none';
    // 选手风采：内容与开关由超管维护（POST /api/admin/showcase 仅超管），非超管隐藏入口
    const navShowcase = document.getElementById('navShowcase');
    if (navShowcase) navShowcase.style.display = isSuperAdminMe() ? '' : 'none';
    // 多门店：加载门店列表并渲染侧边栏门店切换器（超管可选全部门店；店长固定本店）
    loadStoreList().catch(() => {});
  }).catch(() => {});

  // 同步状态
  updateSyncStatus();
  if (settings.autoSync) {
    SyncManager.connectWS(settings.syncServer);
  }

  // 监听同步消息
  SyncManager.onMessage((msg) => {
    handleSyncMessage(msg);
  });

  // 导航事件
  document.querySelectorAll('.nav-item').forEach(item => {
    item.addEventListener('click', () => {
      const page = item.dataset.page;
      navigateTo(page);
    });
  });

  // 加载默认页面
  navigateTo('dashboard');

  // 定时器：自动升级盲注 + 刷新当前比赛页面
  setInterval(() => {
    const t = Store.getActiveTournament();
    if (!t) return;

    // 自动升级检测
    if (t.status === 'running') {
      const remaining = Store.getRemainingTime(t.id);
      if (remaining <= 0) {
        // 检查是否已经处理过这个自动升级（避免重复触发）
        const breakChanged = t.isOnBreak !== lastAutoAdvanceBreak;
        const levelChanged = t.currentLevel !== lastAutoAdvanceLevel;
        if (!breakChanged && !levelChanged) {
          Store.autoAdvance(t.id);
          Store.broadcastUpdate(t.id);
          playSound('level_up');
        }
      }
      lastAutoAdvanceLevel = t.currentLevel;
      lastAutoAdvanceBreak = t.isOnBreak;
    }

    // 刷新当前比赛页面
    if (currentPage === 'tournament') {
      renderTournamentControl(document.getElementById('headerActions'), document.getElementById('mainBody'));
    }
  }, 1000);
}

document.addEventListener('DOMContentLoaded', () => {
  bindAdminLoginForm();
  checkAdminAuth();
  // 前端版本自检：每 2 分钟 + 切回前台时各查一次；只提示「有新版本」，绝不自动刷新整页
  setInterval(checkFrontendVersion, 120000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) checkFrontendVersion(); });
  const verEl = document.getElementById('adminLoginVer');
  if (verEl && BUILD_TEXT) verEl.textContent = BUILD_TEXT;
});

// 同步消息触发的整页重渲染合并：突发多条消息时只渲染一次，降低 DOM 重建开销
let _syncRenderTimer = null;
let _syncRenderOpts = undefined;
// 会话失效后置 true：所有「广播/定时」驱动的刷新立即停摆，避免登录层之上还在不停重渲染
let __realtimePaused = false;
function scheduleSyncRender(navOpts) {
  if (__realtimePaused) return;
  // 系统设置页是纯表单页：任何远程同步推送都不应触发它的整页重建，
  // 否则输入框会被反复替换 → 丢焦点 + 整个页面看起来「抖动 / 乱跳」。
  if (currentPage === 'settings') return;
  if (navOpts !== undefined) _syncRenderOpts = navOpts;
  if (_syncRenderTimer) return;
  _syncRenderTimer = setTimeout(() => {
    _syncRenderTimer = null;
    const o = _syncRenderOpts; _syncRenderOpts = undefined;
    // 全局流水页已在屏上时只做数据层软刷新（内容没变就不重建 DOM）：
    // 广播一来就整页重建会让人误以为「页面在不停地刷新」
    if (currentPage === 'transactions' && document.getElementById('txDetailBody')) {
      loadTransactionsView({ skipPush: !!(o && o.skipPush), keepView: true });
      return;
    }
    navigateTo(currentPage, o);
  }, 80);
}

// 全局流水 / 操作日志 / 会员管理 / 赛事统计 是数据敏感页面，需要重新拉取保证「不差、不错」。
// 全局流水页额外带 keepView：整页重建后恢复搜索框焦点与明细滚动位置，用户无感。
let _flowRefreshTimer = null;
function scheduleFlowRefresh(needPull) {
  if (__realtimePaused) return;
  if (_flowRefreshTimer) return;
  _flowRefreshTimer = setTimeout(async () => {
    _flowRefreshTimer = null;
    if (needPull) await pullLocalFlowFromServer();
    const pages = ['transactions', 'members', 'oplogs', 'stats', 'players'];
    if (pages.includes(currentPage)) {
      // skipPush：由广播触发的刷新不再回推本地镜像，避免多端之间形成广播回环
      scheduleSyncRender({ skipPush: true, keepView: true });
    }
  }, 260);
}

// 同步消息处理 =======
// 快照签名：内容一致就跳过整页重建（断线重连 / 镜像回环时避免页面反复刷新）
let __lastSnapshotSig = '';
function snapshotSig(msg) {
  const ts = (msg.tournaments || []).map(t =>
    [t.id, t._ts || '', t.status || '', (t.players || []).length, t.currentLevel || 0, t.isOnBreak ? 1 : 0].join(':')).join('|');
  return [msg.activeId || '', (msg.members || []).length, ts].join('#');
}
function handleSyncMessage(msg) {
  if (msg.type === 'ws_connected') {
    updateSyncStatus(true);
    // 推送本地完整状态给服务器（维护比赛镜像，供选手端自助报名使用）
    SyncManager.broadcast(Store.getStateSnapshot());
    // 重新连接后请求最新状态（若其他设备有数据）
    SyncManager.requestState();
  } else if (msg.type === 'ws_disconnected') {
    updateSyncStatus(false);
  } else if (msg.type === 'request_state') {
    // 其他设备请求完整状态快照
    if (Store.getAllTournaments().length > 0) {
      SyncManager.broadcast(Store.getStateSnapshot());
    }
  } else if (msg.type === 'state_snapshot') {
    if (msg._serverMirror) {
      // 服务器镜像快照：逐比赛智能合并（_ts 后修改者胜），避免旧镜像覆盖本地新数据
      (msg.tournaments || []).forEach(t => Store.applyRemoteData(t));
      if (Array.isArray(msg.members) && msg.members.length > 0) {
        Store.applyRemoteMembers(msg.members);
      }
    } else {
      // 其他管理端/大屏端的完整快照：整体应用
      Store.applyStateSnapshot(msg.tournaments, msg.activeId, msg.members);
    }
    currentTournamentId = Store.getActiveTournamentId();
    // 内容一致就不重建页面：断线重连会补发快照，若无脑重建会让人以为「页面一直在刷新」
    const sig = snapshotSig(msg);
    if (sig === __lastSnapshotSig) return;
    __lastSnapshotSig = sig;
    // 系统设置页是表单页：断线重连补发的快照不应触发整页重建（丢焦点 / 抖动）
    if (currentPage !== 'settings') navigateTo(currentPage);
  } else if (msg.type === 'members_updated') {
    Store.applyRemoteMembers(msg.members);
    scheduleSyncRender();
  } else if (msg.type === 'account_updated') {
    // 服务端线上用户数据变化（充值/报名/发门票/结算…）→ 刷新数据敏感页面
    scheduleFlowRefresh(false);
  } else if (msg.type === 'local_flow_updated') {
    // 其他管理端推送了本地会员镜像 → 拉取合并 + 刷新（排除发起端自身，避免回环）
    if (msg.origin && msg.origin === ADMIN_CLIENT_ID) return;
    if (Date.now() - __lastLocalFlowPushAt < 1200) return;
    scheduleFlowRefresh(true);
  } else if (msg.type === 'tournament_changed' || msg.type === 'data_updated') {
    // 应用远程数据（多设备同步的核心）
    if (msg.data) {
      Store.applyRemoteData(msg.data);
    }
    if (msg.tournamentId) {
      currentTournamentId = msg.tournamentId;
      Store.setActiveTournament(msg.tournamentId);
    } else if (msg.type === 'tournament_changed') {
      // 比赛被删除（无 tournamentId），请求完整状态
      SyncManager.requestState();
    }
    scheduleSyncRender();
  } else if (msg.type === 'tournament_deleted') {
    // 其他端删除比赛 → 本地同步删除
    Store.deleteTournament(msg.id);
    if (currentTournamentId === msg.id) {
      currentTournamentId = Store.getActiveTournamentId();
    }
    navigateTo(currentPage);
  } else if (msg.type === 'config_updated') {
    // 管理端保存俱乐部名称/门票价后广播，所有后台页面立即同步
    const cfg = msg.config || {};
    if (cfg.clubName) {
      const clubEl = document.getElementById('clubName');
      if (clubEl) clubEl.textContent = cfg.clubName;
      const subEl = document.getElementById('adminLoginSub');
      if (subEl) subEl.textContent = cfg.clubName + ' 比赛管理系统';
      const s = Store.getSettings();
      Store.saveSettings({ ...s, clubName: cfg.clubName });
    }
  } else if (msg.type === 'whitelist_updated') {
    // 其它端（含手机小程序）改了免票白名单 → 拉取服务器版本覆盖本地（排除本端自己触发的回声）
    if (msg.origin && msg.origin === ADMIN_CLIENT_ID) return;
    pullWhitelistFromServer();
  }
}

function updateSyncStatus(connected) {
  const dot = document.getElementById('syncDot');
  const text = document.getElementById('syncText');
  if (connected === undefined) {
    connected = SyncManager.isWSConnected();
  }
  if (connected) {
    dot.classList.add('connected');
    text.textContent = '已连接同步';
  } else {
    dot.classList.remove('connected');
    text.textContent = '未连接同步';
  }
}

// 页面导航 =======
function navigateTo(page, navOpts) {
  if (page === 'settings' && !isSuperAdminMe()) {
    showToast('仅超级管理员可使用系统设置', 'warning');
    page = 'dashboard';
  }
  if (page === 'showcase' && !isSuperAdminMe()) {
    showToast('仅超级管理员可管理选手风采', 'warning');
    page = 'dashboard';
  }
  currentPage = page;
  document.querySelectorAll('.nav-item').forEach(item => {
    item.classList.toggle('active', item.dataset.page === page);
  });

  const titles = {
    dashboard: '赛事总览',
    tournament: '当前比赛',
    players: '选手管理',
    members: '会员管理',
    stores: '门店管理',
    blinds: '盲注结构',
    payouts: '奖励圈分配',
    whitelist: '免票白名单',
    rankings: '榜单排名',
    showcase: '选手风采',
    oplogs: '操作日志',
    settings: '系统设置',
  };
  document.getElementById('pageTitle').textContent = titles[page] || '';

  const headerActions = document.getElementById('headerActions');
  const mainBody = document.getElementById('mainBody');

  // 离开全局流水页：停止自动刷新定时器
  if (page !== 'transactions' && typeof stopTxAutoRefresh === 'function') stopTxAutoRefresh();

  switch(page) {
    case 'dashboard': renderDashboard(headerActions, mainBody); break;
    case 'tournament': renderTournamentControl(headerActions, mainBody); break;
    case 'players': renderPlayerManagement(headerActions, mainBody); break;
    case 'members': renderMemberManagement(headerActions, mainBody); break;
    case 'stores': renderStores(headerActions, mainBody); break;
    case 'blinds': renderBlindStructure(headerActions, mainBody); break;
    case 'payouts': renderPayouts(headerActions, mainBody); break;
    case 'whitelist': renderWhitelist(headerActions, mainBody); break;
    case 'rankings': renderAdminRankings(headerActions, mainBody); break;
    case 'showcase': renderShowcase(headerActions, mainBody); break;
    case 'oplogs': renderOperationLogs(headerActions, mainBody); break;
    case 'transactions': renderTransactions(headerActions, mainBody, navOpts); break;
    case 'stats': renderTournamentStats(headerActions, mainBody); break;
    case 'settings': renderSettings(headerActions, mainBody); break;
  }
}

// 赛事总览 =======
// 赛事日期分组键：优先开赛日期，其次创建日期（YYYY-MM-DD，可字典序比较）
function tournamentDateKey(t) {
  const src = (t.startTime && !isNaN(new Date(t.startTime).getTime())) ? new Date(t.startTime) : new Date(t.createdAt);
  if (isNaN(src.getTime())) return '未知日期';
  const pad = n => String(n).padStart(2, '0');
  return `${src.getFullYear()}-${pad(src.getMonth() + 1)}-${pad(src.getDate())}`;
}

// 日期组的展开/收起状态（localStorage 持久化：dateKey → 是否收起）
const DASH_GROUP_KEY = 'poker_dash_group_state';
function getDashGroupState() {
  try { return JSON.parse(localStorage.getItem(DASH_GROUP_KEY) || '{}'); } catch (e) { return {}; }
}
function toggleDashGroup(dateKey) {
  const body = document.getElementById('dashGroupBody_' + dateKey);
  if (!body) return;
  const collapsed = body.style.display === 'none';
  const state = getDashGroupState();
  state[dateKey] = !collapsed; // 记录用户显式选择的收起状态
  localStorage.setItem(DASH_GROUP_KEY, JSON.stringify(state));
  body.style.display = collapsed ? '' : 'none';
  const arrow = document.getElementById('dashGroupArrow_' + dateKey);
  if (arrow) arrow.textContent = collapsed ? '▾' : '▸';
}

// 赛事卡片 meta 时间格式化：创建时间 + 开赛时间，同一天则省略日期
function formatCardMetaTime(createdAt, startTime) {
  const fmt = (d) => {
    if (!d || isNaN(d.getTime())) return '';
    const pad2 = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  };
  const c = createdAt ? new Date(createdAt) : null;
  const s = startTime ? new Date(startTime) : null;
  const cStr = fmt(c);
  const sStr = fmt(s);
  if (!cStr && !sStr) return '';
  const sameDay = c && s &&
    c.getFullYear() === s.getFullYear() &&
    c.getMonth() === s.getMonth() &&
    c.getDate() === s.getDate();
  const cTime = c ? `${String(c.getHours()).padStart(2, '0')}:${String(c.getMinutes()).padStart(2, '0')}` : '';
  const sTime = s ? `${String(s.getHours()).padStart(2, '0')}:${String(s.getMinutes()).padStart(2, '0')}` : '';
  const createPart = cStr ? `创建于 ${sameDay ? cTime : cStr}` : '';
  const startPart = sStr ? `开赛 ${sameDay ? sTime : sStr}` : '';
  if (createPart && startPart) return `${createPart} · ${startPart}`;
  return createPart || startPart;
}

// 经营总览（财务快照，超管） =======
// 库存盘点（当前余额/未使用门票/会员数）是「时点值」，每次刷新都重新请求，不做缓存；
// 但**内容没变就不重绘**：否则面板每 10 秒重画一次，用户会以为「浏览器一直在刷新」。
let __ovToken = 0;
let __ovKey = '';  // 上次绘制内容（不含时间戳）→ 内容一致则跳过重绘
let __ovHtml = ''; // 上次绘制到页面的完整 HTML（含绘制时刻），用于页面重建后瞬时铺底
async function loadOverviewStats(slotId) {
  const slot = document.getElementById(slotId || 'finOverviewSlot');
  if (!slot) return;
  const tk = ++__ovToken;
  if (!isSuperAdminMe()) { __ovKey = ''; __ovHtml = ''; slot.innerHTML = ''; return; }
  // 流入/流出与「财务报表」同一份数据（当前统计期间的 fin），保证两处数字一致
  const fin = txBlockFin('ov'); // 经营总览的独立期间（默认跟随顶部）
  const htmlOf = (inv, gen) => renderOverviewStatsHtml(fin, (inv && inv.online) || {}, (inv && inv.local) || {}, gen);
  if (!slot.firstElementChild) slot.innerHTML = __ovHtml || '<div class="ov-panel ov-loading">正在统计经营总览…</div>';
  try {
    const d = await adminApi('/api/admin/overview-stats');
    if (__ovToken !== tk) return;
    const inv = d.inv || {};
    const key = htmlOf(inv, ''); // 不含时间戳的渲染结果：只有它变了才算「数据变了」
    if (key === __ovKey) return; // 数据无变化 → 完全不碰 DOM（页面看不到任何刷新）
    __ovKey = key;
    __ovHtml = htmlOf(inv, d.generatedAt);
    slot.innerHTML = __ovHtml;
  } catch (e) {
    if (__ovToken !== tk) return;
    slot.innerHTML = '<div class="ov-panel ov-warn">⚠ 经营总览加载失败（服务器暂不可达）。刷新页面可重试。</div>';
  }
}
// 取某资产/方向/渠道的累计量（余额取金额，其余取数量）
function ovQty(fin, asset, dir, label) {
  const e = ((fin && fin.channels) || []).find(c => c.asset === asset && c.dir === dir && c.label === label);
  return e ? (asset === 'money' ? (e.amount || 0) : (e.qty || 0)) : 0;
}
function ovCard(title, linesHtml, stockHtml) {
  return `<div class="ov-card">
    <div class="oc-title">${title}</div>
    <div class="ov-rows">${linesHtml.join('')}</div>
    ${stockHtml ? `<div class="ov-rows ov-stockline">${stockHtml}</div>` : ''}
  </div>`;
}
function renderOverviewStatsHtml(fin, online, local, generatedAt) {
  const sum = (o, l) => (Number(o) || 0) + (Number(l) || 0);
  const absTk = (v) => Math.abs(Number(v) || 0);
  const qtyTxt = (n) => n ? `${n > 0 ? '+' : ''}${n.toLocaleString('zh-CN')}` : '0';
  const pcs = (v) => Math.abs(Number(v) || 0).toLocaleString('zh-CN');
  const y = (v) => fmtMoney(Math.abs(Number(v) || 0));
  const src = (o, l, unit) => `<span class="ov-src">线上 ${pcs(o)}${unit} · 本地 ${pcs(l)}${unit}</span>`;

  // 各资产卡片数据
  const ticketIn = {
    管理员发放: ovQty(fin, 'ticket', 'in', '管理员发放'),
    奖励门票: ovQty(fin, 'ticket', 'in', '奖励门票'),
    返还门票: ovQty(fin, 'ticket', 'in', '返还门票'),
    余额兑换: ovQty(fin, 'ticket', 'in', '余额兑换门票'),
  };
  const ticketUsedLabels = ['报名', '使用门票', 'Rebuy', 'Addon'];
  const ticketPartUsed = ticketUsedLabels.reduce((s, l) => s + absTk(ovQty(fin, 'ticket', 'out', l)), 0);
  const ticketDeduct = absTk(ovQty(fin, 'ticket', 'out', '扣门票'));
  const ticketStock = sum(online.tickets, local.tickets);
  const tInSeg = Object.entries(ticketIn).filter(([, v]) => v).map(([k, v]) => `${k} <b>${pcs(v)}</b> 张`).join(' · ') || '暂无记录';

  const moneyOtherIn = ['管理员发放', '退赛退款', '余额退款'].reduce((s, l) => s + absTk(ovQty(fin, 'money', 'in', l)), 0);
  const moneyOutOther = absTk(ovQty(fin, 'money', 'out', '管理员扣除'));
  const moneyOutExchange = absTk(ovQty(fin, 'money', 'out', '余额兑换门票'));
  const balanceStock = sum(online.balance, local.balance);

  const monthlyIn = absTk(ovQty(fin, 'monthly', 'in', '奖励月票')) + absTk(ovQty(fin, 'monthly', 'in', '管理员发放')) + absTk(ovQty(fin, 'monthly', 'in', '返还月票'));
  const monthlyOut = absTk(ovQty(fin, 'monthly', 'out', '使用月票')) + absTk(ovQty(fin, 'monthly', 'out', '扣月票'));
  const monthlyStock = sum(online.monthly, local.monthly);

  const champIn = absTk(ovQty(fin, 'champion', 'in', '日常赛冠军奖励'));
  const champOut = absTk(ovQty(fin, 'champion', 'out', '冠军赛报名消耗')) + absTk(ovQty(fin, 'champion', 'out', '管理员扣减'));
  const champStock = sum(online.champion, local.champion);

  const ptsTotal = Number(fin.points) || 0;
  const invIssue = fin.invitationIssue || 0;
  const invUse = fin.invitationUse || 0;
  const invRefund = fin.invitationRefund || 0;
  const invUnused = sum(online.inviteUnused, local.inviteUnused);

  const memberCount = sum(online.count, local.count);
  const genTxt = generatedAt ? ' · 统计至 ' + fmtDateTime(generatedAt) : '';
  const cards = [
    ovCard('🎫 门票', [
      ovLineHtml('管理员发放', `${pcs(ticketIn['管理员发放'])} 张`),
      ovLineHtml('奖励门票', `${pcs(ticketIn['奖励门票'])} 张`),
      ovLineHtml('返还 / 余额兑换', `${pcs(ticketIn['返还门票'] + ticketIn['余额兑换'])} 张`),
      ovLineHtml('参赛消耗（报名 / Rebuy / Addon / 使用）', `<span class="ov-num-down">-${pcs(ticketPartUsed)} 张</span>`),
      ovLineHtml('管理员扣票', ticketDeduct ? `<span class="ov-num-down">-${pcs(ticketDeduct)} 张</span>` : '-'),
    ], ovStockHtml('当前未使用门票', `${pcs(ticketStock)} 张`, src(online.tickets, local.tickets, '张'))),
    ovCard('💰 余额', [
      ovLineHtml('充值', `<span class="ov-num-up">+¥${y(fin.recharge)}</span>`),
      ovLineHtml('其他收入（管理员发放 / 退款）', moneyOtherIn ? `<span class="ov-num-up">+¥${y(moneyOtherIn)}</span>` : '-'),
      ovLineHtml('支出（兑换门票 / 管理员扣除）', (moneyOutExchange + moneyOutOther) ? `<span class="ov-num-down">-¥${y(moneyOutExchange + moneyOutOther)}</span>` : '-'),
      ovLineHtml('其中 · 兑换门票', moneyOutExchange ? `<span class="ov-num-down">-¥${y(moneyOutExchange)}</span>` : '-'),
    ], ovStockHtml('当前会员余额合计', `¥${y(balanceStock)}`, src(online.balance, local.balance, '¥'))),
    ovCard('🗓 月票', [
      ovLineHtml('奖励 / 发放 / 返还', `<span class="ov-num-up">+${pcs(monthlyIn)} 张</span>`),
      ovLineHtml('使用 / 扣减', monthlyOut ? `<span class="ov-num-down">-${pcs(monthlyOut)} 张</span>` : '-'),
    ], ovStockHtml('当前未使用月票', `${pcs(monthlyStock)} 张`, src(online.monthly, local.monthly, '张'))),
    ovCard('🏆 冠军卡', [
      ovLineHtml('冠军奖励 / 发放', champIn ? `<span class="ov-num-up">+${pcs(champIn)} 张</span>` : '-'),
      ovLineHtml('冠军赛消耗 / 扣减', champOut ? `<span class="ov-num-down">-${pcs(champOut)} 张</span>` : '-'),
    ], ovStockHtml('当前未使用冠军卡', `${pcs(champStock)} 张`, src(online.champion, local.champion, '张'))),
    ovCard('⭐ 积分', [
      ovLineHtml('名次奖励积分', `<span class="ov-num-up">+${ptsTotal.toLocaleString('zh-CN')} 分</span>`),
      ovLineHtml('说明', '仅用于段位成长，不可兑换消耗'),
    ], ''),
    ovCard('📩 邀请函', [
      ovLineHtml('发放', `${pcs(invIssue)} 笔`),
      ovLineHtml('报名核销 / 返还', `${pcs(invUse)} 笔 / ${pcs(invRefund)} 笔`),
    ], ovStockHtml('当前未使用邀请函', `${pcs(invUnused)} 笔`, src(online.inviteUnused, local.inviteUnused, '笔'))),
  ].join('');

  return `<div class="ov-panel">
    <div class="ov-head">
        <div class="t">&#128202; 经营总览（财务快照）${txBlockPill('ov', false, true)}<span class="ov-src">线上+本地${genTxt}${__txOffline ? '（离线：仅本地）' : ''}</span></div>
      <div class="ov-src">账户/会员共 ${memberCount.toLocaleString('zh-CN')} 个 · 流入/流出随统计期间联动，库存为当前实值</div>
    </div>
    <div class="ov-grid">${cards}</div>
  </div>`;
}
function ovLineHtml(k, v) { return `<div class="ov-line"><span class="k">${k}</span><span class="v">${v}</span></div>`; }
function ovStockHtml(k, v, srcHtml) {
  return `<div class="ov-line ov-stock"><span class="k">${k}</span><span class="v">${v}</span>${srcHtml ? ' ' + srcHtml : ''}</div>`;
}

function renderDashboard(headerActions, mainBody) {
  headerActions.innerHTML = `<button class="btn btn-primary" onclick="showCreateTournamentModal()">+ 创建比赛</button>
    <button class="btn btn-sm" onclick="openSpecialPrizePendingModal()">&#127873; 待发奖品</button>`;

  const tournaments = Store.getAllTournaments();

  if (tournaments.length === 0) {
    mainBody.innerHTML = `
      <div class="empty-state">
        <div class="icon">&#127183;</div>
        <div class="title">暂无比赛</div>
        <div style="margin-bottom: 16px;">点击右上角创建第一场比赛</div>
        <button class="btn btn-primary" onclick="showCreateTournamentModal()">+ 创建比赛</button>
      </div>`;
    return;
  }

  const activeId = Store.getActiveTournamentId();
  const groupState = getDashGroupState();

  // 按日期分组（历史比赛记录保留，按日期归类展示，可展开/收起）
  const groups = new Map();
  for (const t of tournaments) {
    const key = tournamentDateKey(t);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(t);
  }
  const sortedKeys = [...groups.keys()].sort((a, b) => (b === '未知日期' ? -1 : a === '未知日期' ? 1 : b.localeCompare(a)));

  const cardHtml = (t) => {
    const stats = Store.getTournamentStats(t.id);
    const isActive = t.id === activeId;
    const statusBadge = getStatusBadge(t.status);
    const typeLabel = ADMIN_TOURNAMENT_TYPE_LABELS[t.type] || '日赛';
    const typeClass = t.type && t.type.startsWith('entertainment') ? 'type-entertainment' : 'type-regular';
    const metaTimeText = formatCardMetaTime(t.createdAt, t.startTime);
    const statTotalLabel = t.status === 'pending' ? '已报名' : '参赛';

    // 赛事规则摘要（门票/人数上限/报名截止/迟到注册/Rebuy/Addon）
    const ruleBits = [];
    ruleBits.push(`报名 ${entryReqLabel(t)}`);
    if (t.rebuyEnabled) ruleBits.push(`Rebuy ${Math.max(1, t.rebuyTickets || 1)} 张票`);
    if (t.addonEnabled) ruleBits.push(`Addon ${Math.max(1, t.addonTickets || 1)} 张票`);
    if (t.maxPlayers > 0) ruleBits.push(`上限 ${t.maxPlayers} 人`);
    if (t.maxTables > 0) ruleBits.push(`最多 ${t.maxTables} 桌`);
    if (t.signupDeadlineMinutes > 0) ruleBits.push(`报名截止开赛前 ${t.signupDeadlineMinutes} 分钟`);
    if (t.lateRegLevels > 0) ruleBits.push(`迟到报名前 ${t.lateRegLevels} 级`);
    if (t.rebuyEnabled) {
      const rebuyParts = [];
      if (t.rebuyMaxLevels > 0) rebuyParts.push(`前 ${t.rebuyMaxLevels} 级`);
      if (t.rebuyMaxTimes > 0) rebuyParts.push(`限 ${t.rebuyMaxTimes} 次`);
      ruleBits.push(`Rebuy${rebuyParts.length ? '（' + rebuyParts.join('，') + '）' : ''}`);
    }
    if (t.addonEnabled) {
      const addonParts = [];
      if (t.addonMaxLevels > 0) addonParts.push(`前 ${t.addonMaxLevels} 级`);
      if (t.addonMaxTimes > 0) addonParts.push(`限 ${t.addonMaxTimes} 次`);
      ruleBits.push(`Addon${addonParts.length ? '（' + addonParts.join('，') + '）' : ''}`);
    }
    const rulesText = ruleBits.length ? `<div class="tc-rules">${ruleBits.map(b => `<span class="tc-rule-tag">${b}</span>`).join('')}</div>` : '';

    return `
      <div class="tournament-card ${isActive ? 'active' : ''}" onclick="selectTournament('${t.id}')">
        <div class="tc-header">
          <div>
            <div class="tc-name">${escapeHtml(t.name)} <span class="tc-type-badge ${typeClass}">${escapeHtml(typeLabel)}</span></div>
            <div class="tc-meta">${metaTimeText ? '&#128336; ' + escapeHtml(metaTimeText) : ''}</div>
          </div>
          ${statusBadge}
        </div>
        ${Array.isArray(t.tags) && t.tags.length ? `<div style="display:flex;flex-wrap:wrap;gap:6px;margin:8px 0 2px;">${t.tags.map(tag => `<span style="padding:2px 8px;border-radius:8px;font-size:11px;font-weight:700;color:#c4b5fd;background:rgba(124,92,255,.12);border:1px solid rgba(124,92,255,.42);">${escapeHtml(tag)}</span>`).join('')}</div>` : ''}
        <div class="tc-stats">
          <div class="tc-stat">
            <div class="stat-val">${stats ? stats.totalPlayers : 0}${t.maxPlayers > 0 ? '/' + t.maxPlayers : ''}</div>
            <div class="stat-label">${statTotalLabel}</div>
          </div>
          <div class="tc-stat">
            <div class="stat-val">${stats ? stats.remainingPlayers : 0}</div>
            <div class="stat-label">剩余</div>
          </div>
          <div class="tc-stat">
            <div class="stat-val" style="font-size:14px;line-height:1.3;">${entryBoxesOf(t).map(b => `${b.name}${b.name === '免费' ? '' : b.num + '张'}`).join('<br>')}</div>
            <div class="stat-label">报名条件</div>
          </div>
        </div>
        ${rulesText}
        ${t.status === 'finished' && (t.startedAt || t.finishedAt) ? `<div class="tc-meta" style="color:var(--color-text-dim);">开赛: ${t.startedAt ? new Date(t.startedAt).toLocaleString('zh-CN') : '—'} · 结束: ${t.finishedAt ? new Date(t.finishedAt).toLocaleString('zh-CN') : '—'}</div>` : ''}
        <div class="tc-meta">盲注: ${escapeHtml(t.blindStructureName || '自定义')} | 起始筹码: ${t.startingStack.toLocaleString()}</div>
        <div class="tc-actions">
          ${isActive ? '<span class="badge badge-running">当前选中</span>' : `<button class="btn btn-sm btn-primary" onclick="event.stopPropagation(); selectTournament('${t.id}')">选中</button>`}
          ${t.status === 'pending' ? `<button class="btn btn-sm btn-success" onclick="event.stopPropagation(); startTournamentFromCard('${t.id}')">&#9654; 开始比赛</button>` : ''}
          ${t.status === 'running' ? `<button class="btn btn-sm btn-warning" onclick="event.stopPropagation(); pauseCurrentTournament('${t.id}')">&#10073;&#10073; 暂停</button>` : ''}
          ${t.status === 'paused' ? `<button class="btn btn-sm btn-success" onclick="event.stopPropagation(); resumeCurrentTournament('${t.id}')">&#9654; 继续</button>` : ''}
          ${t.status === 'running' || t.status === 'paused' ? `<button class="btn btn-sm" onclick="event.stopPropagation(); nextLevelCurrent('${t.id}')">&#9654; 下一级</button>` : ''}
          ${t.status === 'running' || t.status === 'paused' ? `<button class="btn btn-sm" onclick="event.stopPropagation(); fastForwardCurrent(60, '${t.id}')" title="快进 60 秒">&#9193; +60s</button>` : ''}
          ${t.status === 'running' || t.status === 'paused' ? `<button class="btn btn-sm btn-danger" onclick="event.stopPropagation(); finishCurrentTournament('${t.id}')">&#9724; 结束比赛</button>` : ''}
          <button class="btn btn-sm" onclick="event.stopPropagation(); window.open('screen.html?id=${t.id}', '_blank')">&#128250; 打开大屏</button>
          ${t.status === 'pending' ? `<button class="btn btn-sm" onclick="event.stopPropagation(); showEditTournamentModal('${t.id}')">编辑</button>` : ''}
          <button class="btn btn-sm" onclick="event.stopPropagation(); duplicateTournament('${t.id}')">复制</button>
          <button class="btn btn-sm" onclick="event.stopPropagation(); saveTournamentAsTemplate('${t.id}')">&#128221; 存为模板</button>
          <button class="btn btn-sm" onclick="event.stopPropagation(); showAdminTournamentDetail('${t.id}')">&#128202; 详情</button>
          ${isSuperAdminMe() ? `<button class="btn btn-sm btn-danger" onclick="event.stopPropagation(); confirmDelete('${t.id}')">删除</button>` : ''}
        </div>
      </div>`;
  };

  // 日期组默认：有进行中/未开始比赛的组 + 最近一组展开，其余（历史已结束）默认收起
  const keysWithLive = new Set(sortedKeys.filter(k =>
    groups.get(k).some(t => t.status === 'pending' || t.status === 'running' || t.status === 'paused')
  ));

  let html = '';
  sortedKeys.forEach((key, idx) => {
    const list = groups.get(key);
    const liveCount = list.filter(t => t.status === 'pending' || t.status === 'running' || t.status === 'paused').length;
    const doneCount = list.length - liveCount;
    // 默认：含进行中/未开始的组与最近一组展开，其余历史已结束组收起；用户手动点过则以用户状态为准
    const hasExplicit = Object.prototype.hasOwnProperty.call(groupState, key);
    const collapsed = hasExplicit
      ? groupState[key]
      : (keysWithLive.size > 0 && !keysWithLive.has(key) && idx > 0);
    const label = key === '未知日期' ? '未知日期' : (() => {
      const d = new Date(key + 'T00:00:00');
      const week = ['日', '一', '二', '三', '四', '五', '六'][d.getDay()];
      return `${key}（周${week}）`;
    })();
    html += `
      <div class="dash-group">
        <div class="dash-group-header" onclick="toggleDashGroup('${key}')">
          <span class="dash-group-arrow" id="dashGroupArrow_${key}">${collapsed ? '▸' : '▾'}</span>
          <span class="dash-group-date">&#128197; ${label}</span>
          <span class="dash-group-count">共 ${list.length} 场${liveCount > 0 ? ` · 进行中/待开始 ${liveCount}` : ''}${doneCount > 0 ? ` · 已结束 ${doneCount}` : ''}</span>
        </div>
        <div class="dash-group-body" id="dashGroupBody_${key}" style="${collapsed ? 'display:none;' : ''}">
          <div class="tournament-grid">${list.map(cardHtml).join('')}</div>
        </div>
      </div>`;
  });

  mainBody.innerHTML = html;
}

// 创建 / 编辑比赛弹窗 =======
let editingTournamentId = null; // 当前编辑的比赛 ID（null = 创建模式）

/**
 * 生成盲注结构下拉的 option HTML。
 * 娱乐赛按玩法大类（ENTERTAINMENT_CATEGORIES）分组，并在选项文本中标注
 * 起始筹码与级别数，方便管理员按赛事规模挑选。
 */
function buildStructureOptionsHtml(presets, selectedKey, grouped) {
  const opt = (k) => {
    const s = presets[k];
    const stack = (s.startingStack || 0).toLocaleString();
    return `<option value="${k}"${k === selectedKey ? ' selected' : ''}>${s.name} · ${s.levels.length}级 / 起始 ${stack}</option>`;
  };
  if (!grouped) return Object.keys(presets).map(opt).join('');
  return Object.keys(ENTERTAINMENT_CATEGORIES).map(cat => {
    const items = Object.keys(presets).filter(k => presets[k].category === cat);
    if (!items.length) return '';
    return `<optgroup label="${ENTERTAINMENT_CATEGORIES[cat]}">` + items.map(opt).join('') + '</optgroup>';
  }).join('');
}

/**
 * 生成赛事类型下拉（正规赛 + 娱乐赛按大类分组）
 */
function buildTournamentTypeOptionsHtml(selectedType) {
  const regulars = [
    { value: 'daily', label: '日赛（冠军奖励 1 张冠军卡 · 门票 + 积分）' },
    { value: 'weekly', label: '周赛（门票 + 积分 + 月票）' },
    { value: 'monthly', label: '月赛（报名需 1 张月票 · 门票可选 · 奖励 积分 + 大额月票）' },
    { value: 'master', label: '🎖 大师赛（专属「大师分」奖励，只计入大师赛榜；奖励圈可另加自定义积分列）' },
    { value: 'champion', label: '🏆 冠军赛（报名需 1 张冠军卡 + 可选门票 · 冠军卡由日常赛冠军获得）' },
    { value: 'invitational', label: '📩 邀请赛（验证邀请函 · 按设置扣门票 · 邀请函由管理员手动发放）' },
  ].map(o => `<option value="${o.value}"${selectedType === o.value ? ' selected' : ''}>${o.label}</option>`).join('');
  const entertainments = Object.keys(ENTERTAINMENT_CATEGORIES).map(cat => {
    const items = Object.keys(ENTERTAINMENT_STRUCTURES).filter(k => ENTERTAINMENT_STRUCTURES[k].category === cat);
    if (!items.length) return '';
    return `<optgroup label="${ENTERTAINMENT_CATEGORIES[cat]}">` + items.map(k =>
      `<option value="${k}"${selectedType === k ? ' selected' : ''}>${ENTERTAINMENT_STRUCTURES[k].name}</option>`
    ).join('') + '</optgroup>';
  }).join('');
  return regulars + entertainments;
}

// 生成不重复的默认比赛名称（base + #2/#3…）
function uniqueTournamentName(base, existingNames) {
  const names = new Set(existingNames || []);
  if (!names.has(base)) return base;
  let i = 2;
  while (names.has(base + ' #' + i)) i++;
  return base + ' #' + i;
}

// 生成比赛表单 HTML（v = null 创建模式；v = 赛事对象 编辑模式）
function tournamentFormHtml(v) {
  const isEdit = !!v;
  const pad2 = n => String(n).padStart(2, '0');
  const typeVal = isEdit ? (v.type || 'daily') : 'daily'; // 需在下方 structure 下拉计算前确定
  const defaultNameBase = new Date().toLocaleDateString('zh-CN') + ' 日常锦标赛';
  const existingNames = isEdit ? [] : (Store.getAllTournaments() || []).map(t => t.name);
  const defaultName = isEdit ? '' : uniqueTournamentName(defaultNameBase, existingNames);

  // 开赛时间默认值：创建 = 1 小时后；编辑 = 原值
  let startStr = '';
  if (v && v.startTime && !isNaN(new Date(v.startTime).getTime())) {
    const d = new Date(v.startTime);
    startStr = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  } else {
    const d = new Date(Date.now() + 60 * 60 * 1000);
    startStr = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  // 盲注结构下拉：普通赛用 BLIND_STRUCTURES，娱乐赛用 ENTERTAINMENT_STRUCTURES（按玩法大类分组）；支持自定义结构
  const savedCustoms = getCustomStructures();
  const isEntertainment = typeVal && typeVal.startsWith('entertainment');
  const presetStructures = isEntertainment ? ENTERTAINMENT_STRUCTURES : BLIND_STRUCTURES;
  const defaultKey = isEntertainment ? typeVal : 't20k';
  const selectedStructureKey = isEdit ? (v.blindStructureKey || typeVal) : defaultKey;
  let structureOptions = buildStructureOptionsHtml(presetStructures, selectedStructureKey, isEntertainment);
  // 起始筹码：编辑时取比赛实际值，创建时取所选结构建议值
  const structureForStack = presetStructures[selectedStructureKey] || BLIND_STRUCTURES.t20k;
  const stackVal = num(isEdit ? v.startingStack : structureForStack.startingStack, 20000);
  // 娱乐赛也允许管理员使用自定义结构（高级玩法）
  savedCustoms.forEach(c => {
    structureOptions += `<option value="custom_${c.id}">${escapeHtml(c.name)}（自定义）</option>`;
  });
  structureOptions += `<option value="custom_new">✚ 新建自定义结构…</option>`;
  let matchedKey = null;
  if (isEdit) {
    // 优先匹配已保存的自定义结构，其次匹配预设（含娱乐赛结构）
    const matchedCustom = savedCustoms.find(c => JSON.stringify(c.levels) === JSON.stringify(v.blindStructure)) || null;
    if (matchedCustom) {
      matchedKey = 'custom_' + matchedCustom.id;
      structureOptions = structureOptions.replace(`value="${matchedKey}"`, `value="${matchedKey}" selected`);
    } else {
      matchedKey = Object.keys(presetStructures).find(k => {
        const s = presetStructures[k];
        return s.startingStack === v.startingStack && JSON.stringify(s.levels) === JSON.stringify(v.blindStructure);
      }) || null;
      if (matchedKey) {
        structureOptions = structureOptions.replace(`value="${matchedKey}"`, `value="${matchedKey}" selected`);
      } else {
        structureOptions += `<option value="__custom" selected>${escapeHtml(v.blindStructureName || '自定义结构')}（保持当前）</option>`;
      }
    }
  }

  // 模板下拉（仅创建模式）
  const templateOptionsHtml = (() => {
    const tpls = getTournamentTemplates();
    if (!tpls.length) return '<option value="">暂无模板</option>';
    return '<option value="">选择模板…</option>' + tpls.map(tp => `<option value="${tp.id}">${escapeHtml(tp.name)}</option>`).join('');
  })();

  // 分阶段时长：默认 1-10 级 20 分钟，11 级以后 20 分钟；编辑时读取已有配置
  const ld = isEdit && v.levelDurations && typeof v.levelDurations === 'object' ? v.levelDurations : {};
  const earlyMin = num(ld.earlyDuration != null ? ld.earlyDuration / 60 : (isEdit ? (v.levelDuration || 1200) / 60 : 20), 20);
  const lateMin = num(ld.lateDuration != null ? ld.lateDuration / 60 : (isEdit ? (v.levelDuration || 1200) / 60 : 20), 20);
  const lateStart = num(ld.lateLevelStart, 11);

  const sizeOpts = [10, 9, 8, 7, 6].map(n =>
    `<option value="${n}"${(isEdit ? (v.tableSize || 9) : 9) === n ? ' selected' : ''}>${n} 人${n === 9 ? '（标准）' : n === 10 ? '（满员）' : ''}</option>`
  ).join('');
  function num(x, d) { return (x === undefined || x === null || x === '' || isNaN(x)) ? d : x; }
  function checked(flag) { return (!isEdit || flag) ? 'checked' : ''; }

  return `
    ${!isEdit ? `
    <div class="form-row" style="background:rgba(201,162,75,0.06);border:1px solid rgba(201,162,75,0.18);border-radius:10px;padding:10px 12px;margin-bottom:14px;align-items:center;">
      <div class="form-group" style="margin:0;">
        <label class="form-label" style="margin-bottom:4px;">&#128221; 从模板快速创建</label>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
          <select id="ct_template" style="flex:1;min-width:150px;">${templateOptionsHtml}</select>
          <button type="button" class="btn btn-sm" onclick="applyTemplateFromModal()">载入</button>
          <button type="button" class="btn btn-sm" onclick="saveTemplateFromForm()">存为模板</button>
          <button type="button" class="btn btn-sm" onclick="manageTemplates()">管理模板</button>
        </div>
      </div>
    </div>` : ''}
    <div class="form-row">
      <div class="form-group">
        <label class="form-label">比赛名称</label>
        <input class="input" id="ct_name" placeholder="例: 周末日常锦标赛 #1" value="${isEdit ? escapeHtml(v.name) : escapeHtml(defaultName)}">
      </div>
    </div>
    <div class="form-row">
      <div class="form-group">
        <label class="form-label">赛事标签（选填 · 用户端赛事卡片直接展示）</label>
        <div id="ct_tagChips" style="display:flex;flex-wrap:wrap;gap:6px;margin-bottom:8px;"></div>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
          <input class="input" id="ct_tagInput" placeholder="输入标签后回车，如：女生福利" maxlength="12" style="flex:1;min-width:160px;" onkeydown="if(event.key==='Enter'){event.preventDefault();addTournamentTag();}">
          <button type="button" class="btn btn-sm" onclick="addTournamentTag()">&#10133; 添加</button>
        </div>
        <div id="ct_tagPresets" class="ct-tag-presets"></div>
        <div class="bulk-hint" style="margin-top:6px;line-height:1.6;">标签用于在选手端赛事卡片上直接展示赛事特点（如：浮动奖励 / 女生福利 / 保底奖池），无需点进详情。最多 8 个，每个 ≤12 字。常用标签可在「<a href="javascript:;" onclick="showTagPresetManager()" style="color:var(--color-gold);text-decoration:underline;cursor:pointer;">⚙ 管理预设</a>」里内置，新建赛事点一下即可选中。</div>
      </div>
    </div>
    <div class="form-row">
      <div class="form-group">
        <label class="form-label">赛事特点（选填 · 一句话亮点，历史成绩卡片展示）</label>
        <input class="input" id="ct_features" placeholder="如：深筹慢速 · 浮动奖池 · 快速节奏" maxlength="40" value="${isEdit ? escapeHtml(v.features || '') : ''}">
        <div class="bulk-hint" style="margin-top:6px;line-height:1.6;">用简短词概括本场特色（≤40 字），选手端「历史成绩 / 战绩」卡片会直接展示，让战绩更有辨识度。</div>
      </div>
    </div>
    <div class="form-row">
      <div class="form-group" style="flex:1;">
        <label class="form-label">赛事类型</label>
        <select id="ct_type" onchange="onTournamentTypeChange()">
          ${buildTournamentTypeOptionsHtml(typeVal)}
        </select>
        <div class="bulk-hint" style="margin-top: 6px;">娱乐赛 18 种玩法按大类分组，选中后自动套用该玩法的盲注结构与节奏；不同类型自动套用奖励方案，可在下方自定义调整</div>
        <div id="ct_typeFeeHint" style="margin-top: 6px; font-size: 13px; border-radius: 8px; padding: 8px 10px; display:${typeVal === 'champion' || typeVal === 'invitational' || typeVal === 'monthly' ? 'block' : 'none'};">
          ${typeVal === 'champion'
            ? `<span style="color:#FF8F00;">🏆 冠军赛报名：<b>1 张冠军卡</b>（硬门槛） + 下方「报名所需门票」；门票设为 <b>0</b> 则只扣冠军卡。冠军卡由日常赛冠军获得。</span>`
            : typeVal === 'invitational'
              ? `<span style="color:var(--color-blue);">📩 邀请赛报名：<b>本场邀请函</b>（硬门槛） + 下方「报名所需门票」；门票设为 <b>0</b> 则只验证邀请函。邀请函由管理员发放。</span>`
              : typeVal === 'monthly'
                ? `<span style="color:#7C5CFF;">📅 月赛报名：<b>1 张月票</b>（硬门槛） + 下方「报名所需门票」；门票设为 <b>0</b> 则只扣月票。月票由赛事奖励获得。</span>`
                : ''}
        </div>
      </div>
      <div class="form-group" style="max-width: 240px;">
        <label class="form-label">开赛时间</label>
        <input class="input" type="datetime-local" id="ct_startTime" value="${startStr}">
        <div class="bulk-hint" style="margin-top: 6px;">选手端会展示开赛时间；距开赛不足 30 分钟将无法退赛</div>
      </div>
    </div>
    ${storeSelectHtml('ct_store', { value: isEdit ? (v.storeId || '') : defaultFormStoreId(), label: '举办门店', tip: '赛事奖励圈门票发放到该举办门店的门店门票，不可跨店使用' })}
    <div class="form-row">
      <div class="form-group">
        <label class="form-label">盲注结构</label>
        <select id="ct_structure" onchange="onStructureSelect()">
          ${structureOptions}
        </select>
        <div style="display:flex;gap:8px;margin-top:8px;">
          <button type="button" class="btn btn-sm" onclick="openCustomStructureEditor()">&#10010; 新建自定义</button>
          <button type="button" class="btn btn-sm" onclick="manageCustomStructures()">&#128194; 管理</button>
        </div>
        <div class="bulk-hint" style="margin-top: 6px;">娱乐赛按玩法大类分组（标注级别数 / 起始筹码）；切换结构会自动套用其建议起始筹码与级别时长，可再手动微调</div>
      </div>
      <div class="form-group">
        <label class="form-label">起始筹码</label>
        <input class="input" type="number" id="ct_startingStack" min="100" step="100" value="${stackVal}">
        <div class="bulk-hint" style="margin-top: 6px;">起始筹码 ÷ 首级大盲 = 起始深度；修改后已报名（未开赛）选手筹码自动同步</div>
      </div>
    </div>
    <div id="mechanicInfo"></div>
    <div class="form-row">
      <div class="form-group">
        <label class="form-label">1 至 Level <span id="earlyLevelLabel">${lateStart - 1}</span> 时长 (分钟)</label>
        <input class="input" type="number" id="ct_duration_early" value="${earlyMin}" min="1" oninput="updateEstimatedDuration()">
      </div>
      <div class="form-group">
        <label class="form-label">Level <span id="lateLevelLabel">${lateStart}</span> 以后时长 (分钟)</label>
        <input class="input" type="number" id="ct_duration_late" value="${lateMin}" min="1" oninput="updateEstimatedDuration()">
      </div>
      <div class="form-group">
        <label class="form-label">分界级别（从此级别开始使用后段时长）</label>
        <input class="input" type="number" id="ct_late_start" value="${lateStart}" min="2" max="50" oninput="updateLateStartLabels();updateEstimatedDuration()">
        <div class="bulk-hint" style="margin-top: 6px;">例如 11：Level 1-10 用前段时长，Level 11 起用后段时长</div>
      </div>
    </div>
    <div id="durationEstimate"></div>
    <div class="form-row">
      <div class="form-group">
        <label class="form-label">报名所需门票（张）</label>
        <input class="input" type="number" id="ct_entryTickets" min="0" value="${num(isEdit ? v.entryTickets : (typeVal === 'monthly' ? 0 : 1), 0)}">
        <div class="bulk-hint" id="ct_entryTicketsHint" style="margin-top: 6px;">票制报名：选手报名自动扣除对应张数门票；<b>设为 0 = 免费报名</b>（不扣门票）；免票白名单仅按所选赛事类型免门票</div>
      </div>
    </div>
    <div class="form-row">
      <div class="form-group">
        <label class="form-label">桌数上限（0 = 不限）</label>
        <input class="input" type="number" id="ct_maxTables" value="${num(isEdit ? v.maxTables : 0, 0)}" min="0" placeholder="例如 3">
      </div>
    </div>
    <div class="form-row">
      <div class="form-group">
        <label class="form-label">每桌人数</label>
        <select id="ct_tableSize">${sizeOpts}</select>
      </div>
      <div class="form-group">
        <label class="form-label">最大参赛人数（0 = 不限）</label>
        <input class="input" type="number" id="ct_maxPlayers" value="${num(isEdit ? v.maxPlayers : 0, 0)}" min="0" placeholder="例如 27（约 3 桌）">
        <div class="bulk-hint" style="margin-top: 6px;">满员后选手无法自助报名（管理员可手动添加）；不能小于已报名人数</div>
      </div>
    </div>
    <div class="form-row">
      <div class="form-group">
        <label class="form-label">报名截止（开赛前 N 分钟，0 = 不限）</label>
        <input class="input" type="number" id="ct_signupDeadline" value="${num(isEdit ? v.signupDeadlineMinutes : 30, 30)}" min="0">
        <div class="bulk-hint" style="margin-top: 6px;">到点后选手无法再报名（如 19:00 开赛、截止 30 分钟 → 18:30 停止报名）</div>
      </div>
      <div class="form-group">
        <label class="form-label">迟到报名（开赛后前 N 级别，0 = 关闭）</label>
        <input class="input" type="number" id="ct_lateReg" value="${num(isEdit ? v.lateRegLevels : 2, 2)}" min="0">
        <div class="bulk-hint" style="margin-top: 6px;">专业赛事常允许开赛后前 1-2 个级别内迟到报名</div>
      </div>
    </div>
    <div class="form-row">
      <div class="form-group">
        <label class="form-label">休息间隔 (每几个级别休息一次)</label>
        <input class="input" type="number" id="ct_breakInterval" value="${num(isEdit ? v.breakInterval : 4, 4)}">
      </div>
      <div class="form-group">
        <label class="form-label">休息时长 (分钟)</label>
        <input class="input" type="number" id="ct_breakDuration" value="${num(isEdit ? v.breakDuration / 60 : 10, 10)}">
      </div>
    </div>
    <div class="form-row">
      <div class="form-group">
        <label class="form-label">
          <input type="checkbox" id="ct_rebuyEnabled" ${checked(isEdit ? v.rebuyEnabled : true)}> 允许重买入 (Rebuy)
        </label>
      </div>
      <div class="form-group">
        <label class="form-label">
          <input type="checkbox" id="ct_addonEnabled" ${checked(isEdit ? v.addonEnabled : true)}> 允许附加买入 (Addon)
        </label>
      </div>
    </div>
    <div class="form-row">
      <div class="form-group">
        <label class="form-label">重买入所需门票（张）</label>
        <input class="input" type="number" id="ct_rebuyTickets" min="1" value="${num(isEdit ? v.rebuyTickets : 1, 1)}">
        <div class="bulk-hint" style="margin-top: 6px;">Rebuy 时自动扣除对应张数门票，金额按门票价自动折算</div>
      </div>
      <div class="form-group">
        <label class="form-label">重买入最多至级别</label>
        <input class="input" type="number" id="ct_rebuyMaxLevels" value="${num(isEdit ? v.rebuyMaxLevels : 6, 6)}">
        <div class="bulk-hint" style="margin-top: 6px;">专业规则：仅被淘汰选手可 Rebuy，前 N 个级别内有效</div>
      </div>
    </div>
    <div class="form-row">
      <div class="form-group">
        <label class="form-label">重买入次数上限（0 = 不限）</label>
        <input class="input" type="number" id="ct_rebuyMaxTimes" value="${num(isEdit ? v.rebuyMaxTimes : 3, 3)}" min="0">
        <div class="bulk-hint" style="margin-top: 6px;">专业赛事通常限制每人 Rebuy 次数（默认 3 次）</div>
      </div>
      <div class="form-group"></div>
    </div>
    <div class="form-row">
      <div class="form-group">
        <label class="form-label">附加买入所需门票（张）</label>
        <input class="input" type="number" id="ct_addonTickets" min="1" value="${num(isEdit ? v.addonTickets : 1, 1)}">
        <div class="bulk-hint" style="margin-top: 6px;">Addon 时自动扣除对应张数门票，金额按门票价自动折算</div>
      </div>
      <div class="form-group">
        <label class="form-label">附加买入筹码</label>
        <input class="input" type="number" id="ct_addonStack" value="${num(isEdit ? v.addonStack || v.startingStack : 10000, 10000)}">
      </div>
    </div>
    <div class="form-row">
      <div class="form-group">
        <label class="form-label">Addon 截止级别（前 N 级别内）</label>
        <input class="input" type="number" id="ct_addonMaxLevels" value="${num(isEdit ? v.addonMaxLevels : 6, 6)}" min="0">
        <div class="bulk-hint" style="margin-top: 6px;">专业赛事 Addon 通常在 Rebuy 窗口结束后立即截止</div>
      </div>
      <div class="form-group">
        <label class="form-label">Addon 次数上限（0 = 不限）</label>
        <input class="input" type="number" id="ct_addonMaxTimes" value="${num(isEdit ? v.addonMaxTimes : 1, 1)}" min="0">
        <div class="bulk-hint" style="margin-top: 6px;">专业赛事每人限 1 次 Addon</div>
      </div>
    </div>
    <div class="form-row" style="background:rgba(33,150,243,0.05);border:1px solid rgba(33,150,243,0.18);border-radius:10px;padding:12px 14px;margin-bottom:14px;">
      <div class="form-group" style="margin:0;">
        <label class="form-label" style="margin-bottom:6px;">&#127942; 奖励方案（「进圈名次」与「每名奖励」各自可选：固定 / 动态）</label>
        <div class="reward-line">
          <span class="reward-k">进圈名次</span>
          <select id="ct_placesAuto" onchange="onRewardSchemeChange()" style="padding:4px 8px;border-radius:6px;background:var(--color-bg);color:var(--color-text);border:1px solid var(--color-border);">
            <option value="0" ${(isEdit ? !!v.placesAuto : false) ? '' : 'selected'}>固定人数（下方手动填写）</option>
            <option value="1" ${(isEdit ? !!v.placesAuto : false) ? 'selected' : ''}>动态 · 按报名人数百分比</option>
          </select>
          <span id="ct_placesPctWrap" style="display:${(isEdit ? !!v.placesAuto : false) ? 'inline-flex' : 'none'};align-items:center;gap:4px;flex-wrap:wrap;">
            每 <input class="input" type="number" id="ct_placesPct" value="${num(isEdit ? v.placesPct : 15, 15)}" min="1" max="100" style="width:70px;" oninput="updateRewardPreview()"> % 报名人数进圈
          </span>
        </div>
        <div class="reward-line">
          <span class="reward-k">每名奖励</span>
          <select id="ct_rewardAuto" onchange="onRewardSchemeChange()" style="padding:4px 8px;border-radius:6px;background:var(--color-bg);color:var(--color-text);border:1px solid var(--color-border);">
            <option value="0" ${(isEdit ? !!v.rewardAuto : false) ? '' : 'selected'}>固定奖励表（下方手动填写）</option>
            <option value="1" ${(isEdit ? !!v.rewardAuto : false) ? 'selected' : ''}>动态 · 按门票池比例</option>
          </select>
          <span id="ct_rewardPctWrap" style="display:${(isEdit ? !!v.rewardAuto : false) ? 'inline-flex' : 'none'};align-items:center;gap:4px;flex-wrap:wrap;">
            池 = 报名票 + Rebuy + Addon 的 <input class="input" type="number" id="ct_rewardPct" value="${num(isEdit ? v.rewardPct : 20, 20)}" min="1" max="100" style="width:64px;" oninput="updateRewardPreview()"> %
            <span style="margin-left:2px;">积分 = 每张奖励门票折算 <input class="input" type="number" id="ct_rewardPointsPer" value="${num(isEdit ? v.rewardPointsPer : 20, 20)}" min="0" style="width:60px;" oninput="updateRewardPreview()"> 分（0 = 不发积分）</span>
          </span>
        </div>
        <div class="reward-line" id="ct_minWrap" style="display:${(isEdit ? (!!v.rewardAuto || (v.dynamicRewards !== false && v.type === 'entertainment_bounty')) : false) ? 'inline-flex' : 'none'};">
          <span class="reward-k">触发条件</span>
          <select id="ct_rewardMinBasis" onchange="updateRewardPreview()" style="padding:4px 8px;border-radius:6px;background:var(--color-bg);color:var(--color-text);border:1px solid var(--color-border);">
            <option value="players" ${(isEdit && v.rewardMinBasis === 'tickets') ? '' : 'selected'}>按报名人数</option>
            <option value="tickets" ${(isEdit && v.rewardMinBasis === 'tickets') ? 'selected' : ''}>按总票数（报名+Rebuy+Addon）</option>
          </select>
          ≥ <input class="input" type="number" id="ct_rewardMinPlayers" value="${num(isEdit ? v.rewardMinPlayers : 20, 20)}" min="1" max="500" style="width:64px;" oninput="updateRewardPreview()"> 时启用「动态」；未达到时按上方固定设置执行
        </div>
        <div class="bulk-hint" style="margin:6px 0 0;line-height:1.6;">固定 = 按下方手动「奖励圈人数 / 奖励明细表」；动态 = 满足触发条件后按报名人数与门票池自动重算（未达标期间固定奖励仍有效，两者均可随时调整）。两维互不绑定。</div>
        <div id="ct_rewardSchemePreview" style="margin-top:4px;"></div>
      </div>
    </div>
    <div class="form-row">
      <div class="form-group">
        <label class="form-label">奖励圈人数</label>
        <input class="input" type="number" id="ct_payoutPlaces" value="${num(isEdit ? v.payoutPlaces : 3, 3)}" min="0" oninput="updatePayoutTable()">
        <div class="bulk-hint" style="margin-top: 6px;">进圈选手获得下方奖励明细中的 奖励门票 / 月票 / 奖励积分 / 自定义奖励（奖杯等），各赛事类型仅默认数量不同，奖励结构一致</div>
      </div>
      <div class="form-group" style="display:flex;align-items:flex-end;">
        <button type="button" class="btn btn-sm" onclick="updatePayoutTable()">&#8635; 刷新奖励表</button>
      </div>
    </div>
    <div id="ct_dynamicRow" class="form-row" style="display:flex;background:rgba(201,162,75,0.05);border:1px solid rgba(201,162,75,0.15);border-radius:10px;padding:10px 12px;margin-bottom:14px;align-items:center;">
      <div class="form-group" style="margin:0;flex:1;">
        <label class="form-label" style="display:flex;align-items:center;gap:6px;margin-bottom:4px;">
          <input type="checkbox" id="ct_dynamicRewards" ${(v ? (v.dynamicRewards !== undefined ? (v.dynamicRewards !== false) : false) : (typeVal === 'entertainment_bounty')) ? 'checked' : ''} onchange="onDynamicRewardsToggle()">
          奖励圈随报名人数自动更新
        </label>
        <div class="bulk-hint" style="margin:0;line-height:1.6;">勾选后：满足上方「奖励方案 → 触发条件」（报名人数或总票数）时，按报名人数与门票池自动生成进圈名次与奖励（只发门票与积分，不发月票）；未达标按上方固定设置执行。取消勾选 = 完全固定。赏金猎人默认开启。</div>
      </div>
    </div>
    <div class="form-row">
      <div class="form-group" style="flex:1;">
        <div class="bulk-hint" style="margin-bottom:6px;">奖励明细：每名奖励的 门票 / 月票 / 积分（可点「添加奖励项」自定义追加名次）</div>
        <div id="ct_payoutTable"></div>
        <div id="ct_specialPanel" style="display:none;"></div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px;">
          <button type="button" class="btn btn-sm" onclick="addPayoutPlace()">&#10133; 添加奖励项</button>
          <button type="button" class="btn btn-sm" onclick="removePayoutPlace((parseInt((document.getElementById('ct_payoutPlaces')||{}).value,10)||1)-1)">&#10134; 减少奖励项</button>
          <button type="button" class="btn btn-sm" onclick="addCustomRewardColumn()">&#9998; 添加自定义奖励</button>
          <button type="button" class="btn btn-sm" onclick="addScoreColumn()">&#127942; 添加积分列（独立榜单）</button>
          <button type="button" class="btn btn-sm" onclick="toggleSpecialPrizePanel()">&#127873; 特殊奖励（手动发放）</button>
        </div>
      </div>
    </div>
    <div id="structurePreview" style="margin-top: 16px;">
      <label class="form-label">盲注结构预览</label>
      <table class="data-table" id="previewTable" style="margin-top: 8px;">
        <thead><tr><th>级别</th><th>小盲</th><th>大盲</th><th>前注</th></tr></thead>
        <tbody></tbody>
      </table>
    </div>
  `;
}

// ── 赛事标签编辑器（建赛/编辑弹窗内，最多 8 个，每个 ≤12 字）──
function ctTagsInit(tags) {
  window._ctTagsCache = Array.isArray(tags) ? tags.slice(0, 8) : [];
  renderTournamentTagChips();
}
function renderTournamentTagChips() {
  const box = document.getElementById('ct_tagChips');
  if (!box) return;
  const list = window._ctTagsCache || [];
  if (!list.length) {
    box.innerHTML = '<span style="font-size:12px;color:var(--color-text-dim);">暂无标签</span>';
    return;
  }
  box.innerHTML = list.map((tag, i) =>
    `<span style="display:inline-flex;align-items:center;gap:4px;padding:3px 6px 3px 10px;border-radius:999px;font-size:12px;color:#ffd76a;background:rgba(255,193,7,0.12);border:1px solid rgba(255,193,7,0.42);">${escapeHtml(tag)}<span onclick="removeTournamentTag(${i})" title="移除" style="cursor:pointer;opacity:.75;font-size:14px;line-height:1;">&times;</span></span>`
  ).join('');
}
function addTournamentTag() {
  const input = document.getElementById('ct_tagInput');
  if (!input) return;
  const v = String(input.value || '').trim().slice(0, 12);
  if (!v) return;
  const list = window._ctTagsCache || (window._ctTagsCache = []);
  if (list.indexOf(v) >= 0) { showToast('标签已存在', 'warning'); input.value = ''; return; }
  if (list.length >= 8) { showToast('最多添加 8 个标签', 'warning'); return; }
  list.push(v);
  input.value = '';
  renderTournamentTagChips();
}
function removeTournamentTag(i) {
  const list = window._ctTagsCache || [];
  list.splice(i, 1);
  renderTournamentTagChips();
}

// 标签预设：常用标签后台内置，新建赛事一键点选（无需重复输入）
function addPresetTag(v) {
  v = String(v || '').trim().slice(0, 12);
  if (!v) return;
  const list = window._ctTagsCache || (window._ctTagsCache = []);
  if (list.indexOf(v) >= 0) return;
  if (list.length >= 8) { showToast('最多添加 8 个标签', 'warning'); return; }
  list.push(v);
  renderTournamentTagChips();
}
function renderTournamentTagPresets() {
  const box = document.getElementById('ct_tagPresets');
  if (!box) return;
  const presets = window.__tagPresets || [];
  if (!presets.length) {
    box.innerHTML = `<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:8px;padding:9px 12px;border:1px dashed var(--color-border);border-radius:10px;">
        <span style="font-size:12px;color:var(--color-text-dim);">🏷 还没有常用标签预设</span>
        <button type="button" class="btn btn-sm btn-gold" onclick="showTagPresetManager()">＋ 添加常用标签预设</button>
        <span style="font-size:11px;color:var(--color-text-dim);">内置后，新建赛事点一下即可选中，无需重复输入</span>
      </div>`;
    return;
  }
  box.innerHTML = `<div style="margin-top:8px;padding:9px 12px;border:1px solid var(--color-border);border-radius:10px;background:rgba(255,255,255,0.02);">
      <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:6px;margin-bottom:8px;">
        <span style="font-size:12px;font-weight:700;">🏷 常用标签预设（点一下加入本场标签）</span>
        <button type="button" class="btn btn-sm" onclick="showTagPresetManager()">⚙ 管理预设</button>
      </div>
      <div style="display:flex;align-items:center;flex-wrap:wrap;gap:6px;">
        ${presets.map(t => `<span class="ct-preset" onclick="addPresetTag('${escapeHtml(t)}')" title="点击加入本场标签">+ ${escapeHtml(t)}</span>`).join('')}
      </div>
    </div>`;
}
function showTagPresetManager() {
  const presets = (window.__tagPresets || []).slice();
  showModal('赛事标签预设', `
    <div style="font-size:13px;color:var(--color-text-dim);margin-bottom:10px;">内置常用标签，新建赛事时一键点选，无需重复输入。最多 40 个，每个 ≤12 字。</div>
    <div id="tp_list" style="display:flex;flex-wrap:wrap;gap:6px;margin-bottom:12px;">${(presets.length ? presets.map((t, i) => `<span class="ct-preset ct-preset--managed" onclick="removeTagPreset(${i})">${escapeHtml(t)} <span style="opacity:.6;">✕</span></span>`).join('') : '<span style="font-size:12px;color:var(--color-text-dim);">暂无预设</span>')}</div>
    <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
      <input class="input" id="tp_input" placeholder="输入标签，如：女生福利" maxlength="12" style="flex:1;min-width:160px;" onkeydown="if(event.key==='Enter'){event.preventDefault();addTagPreset();}">
      <button type="button" class="btn btn-sm" onclick="addTagPreset()">&#10133; 添加</button>
    </div>
  `, `
    <button class="btn" onclick="closeModal()">取消</button>
    <button class="btn btn-primary" onclick="saveTagPresets()">保存预设</button>
  `);
}
function addTagPreset() {
  const input = document.getElementById('tp_input');
  if (!input) return;
  const v = String(input.value || '').trim().slice(0, 12);
  if (!v) return;
  const list = window.__tagPresets || (window.__tagPresets = []);
  if (list.indexOf(v) >= 0) { showToast('该预设已存在', 'warning'); input.value = ''; return; }
  if (list.length >= 40) { showToast('最多 40 个预设', 'warning'); return; }
  list.push(v); input.value = '';
  renderTagPresetManagerList();
}
function removeTagPreset(i) {
  const list = window.__tagPresets || [];
  list.splice(i, 1);
  renderTagPresetManagerList();
}
function renderTagPresetManagerList() {
  const box = document.getElementById('tp_list');
  if (!box) return;
  const list = window.__tagPresets || [];
  box.innerHTML = (list.length ? list.map((t, i) => `<span class="ct-preset ct-preset--managed" onclick="removeTagPreset(${i})">${escapeHtml(t)} <span style="opacity:.6;">✕</span></span>`).join('') : '<span style="font-size:12px;color:var(--color-text-dim);">暂无预设</span>');
}
async function saveTagPresets() {
  try {
    const data = await adminApi('/api/admin/tag-presets', { method: 'POST', body: JSON.stringify({ tagPresets: window.__tagPresets || [] }) });
    window.__tagPresets = data.tagPresets || [];
    renderTournamentTagPresets();
    showToast('标签预设已保存', 'success');
    closeModal();
  } catch (e) { showToast(e.message || '保存失败', 'error'); }
}

// 创建比赛弹窗（prefill 可选：从模板载入时预填表单）
function showCreateTournamentModal(prefill) {
  editingTournamentId = null;
  window._pendingCustomId = null;
  window._pendingCustomStructure = null;
  const formT = prefill ? buildPseudoTournament(prefill) : null;
  showModal({
    title: prefill ? '从模板创建比赛（可修改）' : '创建比赛',
    size: 'lg',
    body: tournamentFormHtml(formT),
    footer: `
      <button class="btn" onclick="closeModal()">取消</button>
      <button class="btn btn-primary" onclick="createTournamentFromForm()">创建比赛</button>
    `,
  });
  window._prevStructureValue = document.getElementById('ct_structure').value;
  // 初始化奖励圈表格（模板预填时沿用模板奖励设置）
  window._payoutTicketsCache = (formT && formT.payoutTickets) ? formT.payoutTickets.slice() : [];
  window._payoutMonthlyTicketsCache = (formT && formT.payoutMonthlyTickets) ? formT.payoutMonthlyTickets.slice() : [];
  window._payoutPointsCache = (formT && formT.payoutPoints) ? formT.payoutPoints.slice() : [];
  window._payoutCustomCache = (formT && formT.customRewards) ? formT.customRewards.map(c => ({ ...c, values: (c.values || []).slice() })) : [];
  window._specialPrizesCache = (formT && formT.specialPrizes) ? formT.specialPrizes.map(x => ({ ...x })) : [];
  window._payoutEdited = false;
  updatePayoutTable();
  updateStructurePreview();
  syncDynamicRewardsRow();
  onRewardSchemeChange();
  ctTagsInit(formT ? formT.tags : null);
  loadTagPresets();
}

// 拉取标签预设（内置常用标签），渲染到点选区
function loadTagPresets() {
  adminApi('/api/admin/tag-presets').then(d => {
    if (d && d.ok) { window.__tagPresets = Array.isArray(d.tagPresets) ? d.tagPresets : []; renderTournamentTagPresets(); }
  }).catch(() => {});
}

// 编辑比赛弹窗（仅未开始的比赛可编辑）
function showEditTournamentModal(id) {
  const t = Store.getTournament(id);
  if (!t) return showToast('比赛不存在', 'error');
  if (t.status !== 'pending') return showToast('仅未开始的比赛可编辑', 'error');
  editingTournamentId = id;
  window._prevTournamentType = t.type || 'daily';
  showModal({
    title: `编辑比赛「${escapeHtml(t.name)}」`,
    size: 'lg',
    body: `
      <div style="font-size:12px;color:var(--color-text-dim);margin-bottom:12px;padding:8px 10px;border-radius:8px;background:rgba(255,183,77,0.08);border:1px solid rgba(255,183,77,0.25);">
        &#128204; 已报名 ${(t.players || []).length} 人。修改起始筹码/盲注结构后，已报名选手筹码将同步更新；修改人数/桌数上限不得小于当前已报名规模。
      </div>
      ${tournamentFormHtml(t)}
    `,
    footer: `
      <button class="btn" onclick="closeModal()">取消</button>
      <button class="btn btn-primary" onclick="submitEditTournament()">保存修改</button>
    `,
  });
  updateStructurePreview();
  // 初始化奖励圈表格（使用比赛现有设置）
  window._payoutTicketsCache = (t.payoutTickets || []).slice();
  window._payoutMonthlyTicketsCache = (t.payoutMonthlyTickets || []).slice();
  window._payoutPointsCache = (t.payoutPoints || []).slice();
  window._payoutCustomCache = (t.customRewards || []).map(c => ({ ...c, values: (c.values || []).slice() }));
  window._specialPrizesCache = (t.specialPrizes || []).map(x => ({ ...x }));
  window._payoutEdited = true;
  updatePayoutTable();
  syncDynamicRewardsRow();
  onRewardSchemeChange();
  ctTagsInit(t.tags);
  loadTagPresets();
}

function renderStructurePreview(levels) {
  const tbody = document.querySelector('#previewTable tbody');
  if (!tbody) return;
  tbody.innerHTML = (levels || []).map(level =>
    `<tr><td>${escapeHtml(level.name)}</td><td>${escapeHtml(level.sb)}</td><td>${escapeHtml(level.bb)}</td><td>${escapeHtml(level.ante)}</td></tr>`
  ).join('');
}

// 预计总时长（不含休息）：按当前结构的级别数与前/后段时长实时估算
function updateEstimatedDuration() {
  const box = document.getElementById('durationEstimate');
  if (!box) return;
  const sel = document.getElementById('ct_structure');
  const key = sel ? sel.value : '';
  let levels = 0;
  const s = getStructure(key);
  if (s) {
    levels = s.levels.length;
  } else if (key && key.startsWith('custom_') && key !== 'custom_new') {
    const c = getCustomStructures().find(x => x.id === key.slice(7));
    if (c) levels = c.levels.length;
  } else if (key === 'custom_new' && window._pendingCustomStructure) {
    levels = window._pendingCustomStructure.levels.length;
  } else if (key === '__custom') {
    const t = editingTournamentId ? Store.getTournament(editingTournamentId) : null;
    if (t) levels = (t.blindStructure || []).length;
  }
  const earlyEl = document.getElementById('ct_duration_early');
  const lateEl = document.getElementById('ct_duration_late');
  const splitEl = document.getElementById('ct_late_start');
  if (!levels || !earlyEl || !lateEl || !splitEl) { box.innerHTML = ''; return; }
  const early = Math.max(1, parseInt(earlyEl.value) || 20);
  const late = Math.max(1, parseInt(lateEl.value) || 20);
  const split = Math.max(2, parseInt(splitEl.value) || 11);
  const earlyCount = Math.max(0, Math.min(levels, split - 1));
  const lateCount = Math.max(0, levels - earlyCount);
  const total = earlyCount * early + lateCount * late;
  const h = Math.floor(total / 60);
  const m = total % 60;
  box.innerHTML = `<div class="bulk-hint" style="margin-top:6px;">&#9201; 按当前设置预计打完 ${levels} 级约 <b>${h} 小时 ${m} 分钟</b>（前 ${earlyCount} 级 × ${early} 分 + 后 ${lateCount} 级 × ${late} 分，不含休息）</div>`;
}

// 套用结构的建议级别时长（秒 → 分钟）与分界级别
function applySuggestedDurations(s) {
  if (!s) return;
  const earlyEl = document.getElementById('ct_duration_early');
  const lateEl = document.getElementById('ct_duration_late');
  const lateStartEl = document.getElementById('ct_late_start');
  if (earlyEl && s.earlyDuration) earlyEl.value = Math.round(s.earlyDuration / 60);
  if (lateEl && s.lateDuration) lateEl.value = Math.round(s.lateDuration / 60);
  if (lateStartEl && s.lateLevelStart) lateStartEl.value = s.lateLevelStart;
  updateLateStartLabels();
}

// 渲染娱乐赛玩法说明卡片（纯票制规则，源自 blinds.js 的 mechanic 元数据）
function renderMechanicInfo(structure) {
  const box = document.getElementById('mechanicInfo');
  if (!box) return;
  const m = structure && structure.mechanic;
  if (!m) { box.innerHTML = ''; return; }
  const row = (k, val) => val
    ? `<div style="display:flex;gap:8px;font-size:13px;line-height:1.75;"><span style="color:var(--color-text-dim);min-width:60px;flex-shrink:0;">${k}</span><span>${escapeHtml(val)}</span></div>`
    : '';
  box.innerHTML = `
    <div class="control-panel" style="margin-bottom:14px;">
      <div class="cp-header"><div style="font-size:15px;font-weight:600;">&#127922; ${escapeHtml(structure.name)} · 玩法规则</div></div>
      <div style="padding-top:10px;">
        ${row('池子类型', m.pool)}
        ${row('结算周期', m.cycle)}
        ${row('计分来源', m.charge)}
        ${row('中奖条件', m.win)}
        ${row('注意事项', m.note)}
        <div style="margin-top:10px;font-size:12px;color:var(--color-text-dim);">
          &#9888; 本系统为纯票制：上述「池子 / 赏金 / 罚金」一律以门票 · 月票 · 积分 · 奖杯等虚拟权益结算，不涉及任何现金。
        </div>
      </div>
    </div>`;
}

// applySuggestions=true 时，套用所选结构的建议起始筹码与级别时长（用户主动切换结构 / 切换赛事类型时调用）
function updateStructurePreview(applySuggestions) {
  const key = document.getElementById('ct_structure').value;
  // 自定义结构（编辑模式保持当前）：仅渲染当前比赛的盲注表预览，不覆盖时长输入
  if (key === '__custom') {
    const t = editingTournamentId ? Store.getTournament(editingTournamentId) : null;
    if (t && t.blindStructure) renderStructurePreview(t.blindStructure);
    updateEstimatedDuration();
    return;
  }
  // 新建自定义（尚未保存）：渲染暂存结构
  if (key === 'custom_new') {
    const p = window._pendingCustomStructure;
    if (p && p.levels) renderStructurePreview(p.levels);
    updateEstimatedDuration();
    return;
  }
  // 已保存的自定义结构
  if (key && key.startsWith('custom_')) {
    const c = getCustomStructures().find(x => x.id === key.slice(7));
    if (c) {
      const addonEl = document.getElementById('ct_addonStack');
      if (addonEl) addonEl.value = c.startingStack || 10000;
      const stackEl = document.getElementById('ct_startingStack');
      if (stackEl && applySuggestions) stackEl.value = c.startingStack || 10000;
      renderStructurePreview(c.levels);
      updateEstimatedDuration();
      renderMechanicInfo(null);
    }
    return;
  }
  const structure = getStructure(key);
  if (!structure) return;

  // 套用建议起始筹码与 Addon 筹码（管理员可再手动微调）
  const stackEl2 = document.getElementById('ct_startingStack');
  if (stackEl2 && applySuggestions) stackEl2.value = structure.startingStack;
  const addonEl2 = document.getElementById('ct_addonStack');
  if (addonEl2) addonEl2.value = structure.startingStack;
  // 套用该玩法建议的级别时长（娱乐赛各玩法节奏不同）
  if (applySuggestions && structure.suggested) applySuggestedDurations(structure.suggested);
  renderStructurePreview(structure.levels);
  updateEstimatedDuration();
  renderMechanicInfo(structure);
}

// 奖励圈默认方案：根据赛事类型与奖励人数生成 门票/月票/积分 默认数组
// 日赛 = 门票+积分；周赛在日赛基础上追加月票；月赛月票额度更高
function getPayoutPreset(type, places) {
  const tickets = [], monthly = [], points = [];
  for (let i = 0; i < places; i++) {
    if (type === 'monthly') {
      tickets[i] = Math.max(0, 5 - i);
      monthly[i] = Math.max(0, 5 - i);
      points[i] = Math.max(0, 20 - i * 3);
    } else if (type === 'weekly') {
      tickets[i] = Math.max(0, 3 - i);
      monthly[i] = Math.max(0, 2 - i);
      points[i] = Math.max(0, 10 - i * 2);
    } else if (type.startsWith('entertainment')) {
      // 娱乐赛：奖励结构与常规赛完全一致（门票 + 月票 + 积分），仅数量不同
      tickets[i] = Math.max(0, 2 - i);
      monthly[i] = Math.max(0, 1 - i);
      points[i] = Math.max(0, 8 - i * 2);
    } else { // daily
      tickets[i] = Math.max(0, 3 - i);
      monthly[i] = 0;
      points[i] = Math.max(0, 10 - i * 2);
    }
  }
  return { tickets, monthly, points };
}

// 奖励圈表格动态生成（根据 payoutPlaces 生成输入行，含 门票/月票/积分 + 自定义奖励列）
// 内置「大师分」积分列：只在大师赛赛事的奖励圈出现（不进入「自定义积分类型 / 独立榜单」），
// 结算写入 history.scores['s_master_points']，只喂「大师赛固定榜」。
const MASTER_SCORE_TYPE_ID = 's_master_points';
const MASTER_SCORE_COL_ID = 'cr_master_points';

function updatePayoutTable() {
  const places = Math.max(0, parseInt(document.getElementById('ct_payoutPlaces').value) || 0);
  const container = document.getElementById('ct_payoutTable');
  if (!container) return;  if (places === 0) {
    // 奖励圈人数 0 时仍可按自定义奖励列发放（与发奖逻辑一致）；此处仅提示不生成名次表
    const hasCustom = (window._payoutCustomCache || []).length > 0;
    container.innerHTML = hasCustom
      ? '<div class="bulk-hint" style="color:var(--color-text-dim);">未设固定奖励圈名次：仅按下方自定义奖励列发放（不受名次约束）</div>'
      : '<div class="bulk-hint" style="color:var(--color-text-dim);">奖励圈关闭：不发放奖励门票/月票/积分，可点「添加自定义奖励」按名次补发奖杯等</div>';
    return;
  }
  // 读取现有值（保留已填数据）；缺失项用类型默认方案补齐
  const type = (document.getElementById('ct_type') || {}).value || 'daily';
  const preset = getPayoutPreset(type, places);
  const existingTickets = (window._payoutTicketsCache || []);
  const existingMonthly = (window._payoutMonthlyTicketsCache || []);
  const existingPoints = (window._payoutPointsCache || []);
  const isMasterType = type === 'master';
  // 大师赛专属「大师分」列：切到大师赛自动挂上；其它类型不展示（值保留，方便来回切换不丢输入）
  let customCols = (window._payoutCustomCache || []);
  if (isMasterType && !customCols.some(c => c.scoreTypeId === MASTER_SCORE_TYPE_ID)) {
    customCols = customCols.concat([{ id: MASTER_SCORE_COL_ID, name: '大师分', scoreTypeId: MASTER_SCORE_TYPE_ID, values: new Array(places).fill(0), systemMaster: true }]);
    window._payoutCustomCache = customCols;
  }
  customCols = customCols.filter(c => c.scoreTypeId !== MASTER_SCORE_TYPE_ID || isMasterType);
  // 表头：名次 + 固定列 + 自定义列（可删除）
  let header = '<thead><tr><th>名次</th><th>奖励门票</th><th>月票</th><th>奖励积分</th>';
  header += '<th style="width:34px;"></th>';
  for (const c of customCols) {
    if (c.scoreTypeId === MASTER_SCORE_TYPE_ID) {
      // 系统内置：大师赛专属，不可删除（切到其它赛事类型时自动隐藏）
      header += `<th class="score-col">&#127906; 大师分 <span class="th-badge">大师赛专属</span></th>`;
    } else if (c.scoreTypeId) {
      // 自定义积分列：标出「独立榜单」，避免与内置积分 / 普通自定义奖励混淆
      header += `<th class="score-col">&#127942; ${escapeHtml(c.name || '自定义积分')} <span class="th-badge">独立榜单</span> <button class="btn btn-xs btn-danger" style="margin-left:4px;padding:1px 5px;font-size:11px;" onclick="removeCustomRewardColumn('${escapeAttr(c.id)}')">×</button></th>`;
    } else {
      header += `<th>${escapeHtml(c.name || '自定义')} <button class="btn btn-xs btn-danger" style="margin-left:4px;padding:1px 5px;font-size:11px;" onclick="removeCustomRewardColumn('${escapeAttr(c.id)}')">×</button></th>`;
    }
  }
  header += '</tr></thead>';
  let body = '<tbody>';
  for (let i = 0; i < places; i++) {
    const tVal = existingTickets[i] !== undefined ? existingTickets[i] : preset.tickets[i];
    const mVal = existingMonthly[i] !== undefined ? existingMonthly[i] : preset.monthly[i];
    const pVal = existingPoints[i] !== undefined ? existingPoints[i] : preset.points[i];
    let row = `<tr><td>第 ${i + 1} 名</td>` +
      `<td><input class="input input-sm" type="number" min="0" value="${tVal}" data-idx="${i}" data-field="tickets" oninput="cachePayoutVal()"></td>` +
      `<td><input class="input input-sm" type="number" min="0" value="${mVal}" data-idx="${i}" data-field="monthly" oninput="cachePayoutVal()"></td>` +
      `<td><input class="input input-sm" type="number" min="0" value="${pVal}" data-idx="${i}" data-field="points" oninput="cachePayoutVal()"></td>`;
    for (const c of customCols) {
      const v = Number((c.values || [])[i] || 0);
      row += `<td><input class="input input-sm" type="number" min="0" value="${v}" data-idx="${i}" data-field="custom" data-cid="${escapeAttr(c.id)}" oninput="cachePayoutVal()"></td>`;
    }
    row += `<td><button type="button" class="btn btn-xs btn-danger" title="删除该名次" onclick="removePayoutPlace(${i})">×</button></td>`;
    body += row;
  }
  body += '</tbody>';
  container.innerHTML = `<table class="payout-cfg-table">${header}${body}</table>`;
  cachePayoutVal();
}

// 切换赛事类型：仅对尚未自定义（三项均为 0）的奖励项套用新类型的默认方案，避免覆盖手动填写
function onTournamentTypeChange() {
  const places = Math.max(0, parseInt(document.getElementById('ct_payoutPlaces').value) || 0);
  if (places === 0) { updatePayoutTable(); return; }
  const type = document.getElementById('ct_type').value;
  const preset = getPayoutPreset(type, places);
  const tk = (window._payoutTicketsCache || []).slice();
  const mt = (window._payoutMonthlyTicketsCache || []).slice();
  const pt = (window._payoutPointsCache || []).slice();
  for (let i = 0; i < places; i++) {
    const customized = (tk[i] > 0) || (mt[i] > 0) || (pt[i] > 0);
    if (!customized) {
      tk[i] = preset.tickets[i] || 0;
      mt[i] = preset.monthly[i] || 0;
      pt[i] = preset.points[i] || 0;
    }
  }
  window._payoutTicketsCache = tk;
  window._payoutMonthlyTicketsCache = mt;
  window._payoutPointsCache = pt;
  updatePayoutTable();

  // 切换赛事类型时同步切换盲注结构下拉：娱乐赛显示娱乐赛结构，普通赛显示普通结构
  // 娱乐赛之间互相切换（如蘑菇 → 火锅）同样需要同步，否则结构与玩法不匹配
  const sel = document.getElementById('ct_structure');
  const prevType = window._prevTournamentType || 'daily';
  if (prevType !== type && sel) {
    const oldVal = sel.value;
    const isEntertainment = type.startsWith('entertainment');
    const defaultKey = isEntertainment ? type : 't20k';
    // 自定义结构在任意类型下都保留；若当前选中的是旧类型预设，则切到新类型默认
    const keepCustom = oldVal.startsWith('custom_') || oldVal === 'custom_new' || oldVal === '__custom';
    rebuildStructureSelect(keepCustom ? oldVal : defaultKey, !keepCustom);
  }
  window._prevTournamentType = type;
  // 类型报名说明条（冠军赛=门票+冠军卡 / 邀请赛=邀请函+门票 / 月赛=月票+可选门票）
  const feeEl = document.getElementById('ct_typeFeeHint');
  if (feeEl) {
    if (type === 'champion' || type === 'invitational' || type === 'monthly') {
      feeEl.style.display = 'block';
      feeEl.innerHTML = type === 'champion'
        ? '<span style="color:#FF8F00;">🏆 冠军赛报名：<b>1 张冠军卡</b>（硬门槛） + 下方「报名所需门票」；门票设为 <b>0</b> 则只扣冠军卡。冠军卡由日赛冠军获得。</span>'
        : type === 'monthly'
          ? '<span style="color:#7C5CFF;">📅 月赛报名：<b>1 张月票</b>（硬门槛） + 下方「报名所需门票」；门票设为 <b>0</b> 则只扣月票。</span>'
          : '<span style="color:var(--color-blue);">📩 邀请赛报名：<b>本场邀请函</b>（硬门槛） + 下方「报名所需门票」；门票设为 <b>0</b> 则只验证邀请函。邀请函由管理员发放。</span>';
    } else {
      feeEl.style.display = 'none';
    }
  }
  // 报名门票数：所有类型都允许 0（0 = 免费报名）；月赛默认 0（只扣月票）
  const tkEl = document.getElementById('ct_entryTickets');
  if (tkEl) {
    tkEl.min = '0';
    if (type === 'monthly') tkEl.value = 0;            // 月赛默认不收门票，需要时手动加
    else if ((parseInt(tkEl.value, 10) || 0) < 0) tkEl.value = 0;
    const tkHint = document.getElementById('ct_entryTicketsHint');
    if (tkHint) {
      tkHint.innerHTML = type === 'invitational'
        ? '邀请赛：报名先验证邀请函，再按此张数扣门票（0 = 只验证邀请函、不收门票）；白名单不能豁免'
        : type === 'monthly'
          ? '月赛：报名必扣 1 张月票（硬门槛，白名单不能免）；此张数为额外门票，<b>0 = 不额外收门票</b>'
          : type === 'champion'
            ? '冠军赛：报名必扣 1 张冠军卡；此张数为额外门票，<b>0 = 不额外收门票</b>；白名单不能豁免'
            : '票制报名：选手报名自动扣除对应张数门票；<b>设为 0 = 免费报名</b>（不扣门票）；免票白名单仅按所选赛事类型免门票';
    }
  }
  syncDynamicRewardsRow(true);
}

// 通用双模式奖励方案 =======
// 进圈名次：固定手动 / 动态(报名数×%)；每名奖励：固定表 / 动态(门票池×%)，两维独立可搭配

// 切换进圈/奖励模式 → 显示对应百分比与触发条件输入并预览
function onRewardSchemeChange() {
  const placesAuto = (document.getElementById('ct_placesAuto') || {}).value === '1';
  const rewardAuto = (document.getElementById('ct_rewardAuto') || {}).value === '1';
  const dynChk = !!((document.getElementById('ct_dynamicRewards') || {}).checked);
  const pw = document.getElementById('ct_placesPctWrap');
  const rw = document.getElementById('ct_rewardPctWrap');
  const mw = document.getElementById('ct_minWrap');
  if (pw) pw.style.display = placesAuto ? 'inline-flex' : 'none';
  if (rw) rw.style.display = rewardAuto ? 'inline-flex' : 'none';
  // 触发条件行：动态门票池或赏金快捷动态（主开关勾选）任一启用时可见（门槛对两者均生效）
  if (mw) mw.style.display = (rewardAuto || dynChk) ? 'inline-flex' : 'none';
  // 手动「奖励圈人数 / 奖励明细表」始终可编辑：作为固定奖励与动态未达标时的回落基准
  updateRewardPreview();
  updatePayoutTable();
}

// 实时预览（说明当前模式含义；实际计算在保存/报名后由 Store 完成）
function updateRewardPreview() {
  const box = document.getElementById('ct_rewardSchemePreview');
  if (!box) return;
  const placesAuto = (document.getElementById('ct_placesAuto') || {}).value === '1';
  const rewardAuto = (document.getElementById('ct_rewardAuto') || {}).value === '1';
  const placesPct = parseInt((document.getElementById('ct_placesPct') || {}).value, 10) || 15;
  const rewardPct = parseInt((document.getElementById('ct_rewardPct') || {}).value, 10) || 20;
  const minEl = document.getElementById('ct_rewardMinPlayers');
  const minV = minEl ? minEl.value : '';
  const minPlayers = (minV !== undefined && minV !== null && minV !== '') ? (Math.max(1, parseInt(minV, 10) || 20)) : 20;
  const basisEl = document.getElementById('ct_rewardMinBasis');
  const basis = (basisEl && basisEl.value === 'tickets') ? 'tickets' : 'players';
  const basisTxt = basis === 'tickets' ? '总票数（报名+Rebuy+Addon）' : '报名人数';
  const minTxt = `${basisTxt} ≥ ${minPlayers}`;
  const perEl = document.getElementById('ct_rewardPointsPer');
  const perV = perEl ? perEl.value : '';
  const rewardPer = (perV !== undefined && perV !== null && perV !== '') ? (Math.max(0, parseInt(perV, 10) || 0)) : 20;
  let txt = '';
  if (!placesAuto && !rewardAuto) txt = '当前为固定奖励方案：进圈名次与每名奖励均按下方手动设置，报名人数变化不影响。';
  else if (placesAuto && !rewardAuto) txt = `动态进圈：奖励圈人数 = 报名人数 × ${placesPct}%（3~15 名，报名后自动更新）；每名奖励仍按下方手动表。`;
  else if (!placesAuto && rewardAuto) txt = `动态奖励：${minTxt} 后，每名奖励门票 = (报名票 + Rebuy票 + Addon票) × ${rewardPct}%，按名次从高到低分配（固定 ${(document.getElementById('ct_payoutPlaces')||{}).value || 3} 个名次）${rewardPer > 0 ? `；每张门票另折算 ${rewardPer} 积分` : '；不发积分'}。`;
  else txt = `全动态：${minTxt} 后，进圈 = 报名 × ${placesPct}%；奖励池 = 总投入门票 × ${rewardPct}%，按名次递减瓜分${rewardPer > 0 ? `（另按每张门票折算 ${rewardPer} 积分）` : ''}。报名 / Rebuy / Addon / 退赛均实时重算并同步大屏。`;
  if (rewardAuto) txt += ` ${basisTxt}未满 ${minPlayers} 时，奖励圈与奖励按下方固定设置执行（均可随时修改）。`;
  box.innerHTML = `<div class="bulk-hint" style="margin-top:2px;color:var(--color-text-dim);">ℹ️ ${txt}</div>`;
}

// 同步「奖励圈随报名人数自动更新」主开关行。
// forceDefault=true（切换类型时）：赏金猎人默认勾选，其它类型取消；false/缺省（打开弹窗）：尊重已存配置
function syncDynamicRewardsRow(forceDefault) {
  const rowWrap = document.getElementById('ct_dynamicRow');
  if (!rowWrap) return;
  const type = (document.getElementById('ct_type') || {}).value || 'daily';
  const row = document.getElementById('ct_dynamicRewards');
  if (!row) return;
  rowWrap.style.display = 'flex';
  if (forceDefault) {
    // 切换类型：赏金默认开，其它默认关（不触碰已存的个性化两维配置）
    row.checked = (type === 'entertainment_bounty');
  } else if (type !== 'entertainment_bounty') {
    // 打开弹窗：若「进圈名次 / 每名奖励」两维均已设为动态 → 主开关同步显示勾选
    const pa = (document.getElementById('ct_placesAuto') || {}).value === '1';
    const ra = (document.getElementById('ct_rewardAuto') || {}).value === '1';
    row.checked = !!(pa && ra);
  }
  // 初始化时不改两维下拉（避免把已存的"仅名次动态/仅奖励动态"清成固定）
  onDynamicRewardsToggle(true);
}

// 主开关勾选逻辑
// skipSelects=true：初始化/仅同步展示时不清动「进圈名次 / 每名奖励」两维下拉
function onDynamicRewardsToggle(skipSelects) {
  const row = document.getElementById('ct_dynamicRewards');
  if (!row) return;
  const mw = document.getElementById('ct_minWrap');
  const type = (document.getElementById('ct_type') || {}).value || 'daily';
  const isBounty = type === 'entertainment_bounty';
  if (mw) mw.style.display = (row.checked || ((document.getElementById('ct_rewardAuto') || {}).value === '1')) ? 'inline-flex' : 'none';
  if (!isBounty && !skipSelects) {
    // 非赏金：勾选 = 全动态（两维下拉同步切到动态）；取消 = 全固定
    const pa = document.getElementById('ct_placesAuto');
    const ra = document.getElementById('ct_rewardAuto');
    const target = row.checked ? '1' : '0';
    if (pa && pa.value !== target) pa.value = target;
    if (ra && ra.value !== target) ra.value = target;
  }
  onRewardSchemeChange();
  updatePayoutTable();
}

// 自定义添加奖励项：奖励人数 +1，并追加一行（按当前类型默认补齐新增名次）
function addPayoutPlace() {
  const el = document.getElementById('ct_payoutPlaces');
  if (!el) return;
  el.value = Math.max(1, (parseInt(el.value) || 0) + 1);
  const places = parseInt(el.value) || 0;
  const type = (document.getElementById('ct_type') || {}).value || 'daily';
  const preset = getPayoutPreset(type, places);
  const tk = (window._payoutTicketsCache || []).slice();
  const mt = (window._payoutMonthlyTicketsCache || []).slice();
  const pt = (window._payoutPointsCache || []).slice();
  const last = places - 1;
  if (tk[last] === undefined) tk[last] = preset.tickets[last] || 0;
  if (mt[last] === undefined) mt[last] = preset.monthly[last] || 0;
  if (pt[last] === undefined) pt[last] = preset.points[last] || 0;
  // 自定义列同步补 0
  const customCols = (window._payoutCustomCache || []).map(c => {
    const vals = Array.isArray(c.values) ? c.values.slice() : [];
    if (vals[last] === undefined) vals[last] = 0;
    return { ...c, values: vals };
  });
  window._payoutTicketsCache = tk;
  window._payoutMonthlyTicketsCache = mt;
  window._payoutPointsCache = pt;
  window._payoutCustomCache = customCols;
  updatePayoutTable();
}

// 删除指定名次（回调后整行数据左移，名次重排）
function removePayoutPlace(idx) {
  cachePayoutVal(); // 先把当前输入写回缓存，避免删除后残留旧值
  const el = document.getElementById('ct_payoutPlaces');
  if (!el) return;
  const places = parseInt(el.value, 10) || 0;
  if (places <= 1) { showToast('至少保留 1 个奖励名次', 'error'); return; }
  const cut = (arr) => {
    const a = Array.isArray(arr) ? arr.slice() : [];
    a.splice(idx, 1);
    return a;
  };
  window._payoutTicketsCache = cut(window._payoutTicketsCache);
  window._payoutMonthlyTicketsCache = cut(window._payoutMonthlyTicketsCache);
  window._payoutPointsCache = cut(window._payoutPointsCache);
  window._payoutCustomCache = (window._payoutCustomCache || []).map(c => ({ ...c, values: cut(c.values) }));
  el.value = Math.max(1, places - 1);
  updatePayoutTable();
}

// 添加自定义奖励列（如奖杯、纪念章、实物等）
function addCustomRewardColumn() {
  const places = Math.max(0, parseInt(document.getElementById('ct_payoutPlaces').value) || 0);
  const name = (window.prompt('自定义奖励名称（如：奖杯、纪念章、酒水券）：') || '').trim();
  if (!name) return;
  const customCols = (window._payoutCustomCache || []).slice();
  const values = new Array(places).fill(0);
  customCols.push({ id: 'cr_' + Date.now().toString(36), name, values });
  window._payoutCustomCache = customCols;
  updatePayoutTable();
}

// 删除自定义奖励列
function removeCustomRewardColumn(id) {
  window._payoutCustomCache = (window._payoutCustomCache || []).filter(c => c.id !== id);
  updatePayoutTable();
}

// ── 自定义积分类型（大师积分等）──────────────────────────────────
// 服务端注册表：一个类型 = 一个**独立榜单**（同样可分赛季），与内置「积分榜」互不影响。
let _scoreTypesCache = null;
async function fetchScoreTypes(force) {
  if (_scoreTypesCache && !force) return _scoreTypesCache;
  try {
    const r = await adminApi('/api/admin/score-types');
    _scoreTypesCache = (r && r.scoreTypes) || [];
  } catch (e) { _scoreTypesCache = _scoreTypesCache || []; }
  return _scoreTypesCache;
}

// 添加「自定义积分」列：填已有名称 = 复用同一榜单；填新名称 = 新建积分类型
async function addScoreColumn() {
  const places = Math.max(0, parseInt((document.getElementById('ct_payoutPlaces') || {}).value, 10) || 0);
  const types = await fetchScoreTypes(true);
  const names = types.filter(t => !t.archived).map(t => t.name);
  const tip = '自定义积分列 = 一个独立榜单（与「积分」榜互不影响，同样分赛季）。\n\n'
    + (names.length ? '已有积分类型：' + names.join('、') + '\n填上面的名称 = 复用该榜单；\n' : '')
    + '填新名称 = 新建积分类型（如「大师积分」）。';
  const input = (window.prompt(tip, names[0] || '大师积分') || '').trim();
  if (!input) return;
  const name = input.slice(0, 20);
  let type = types.find(t => t.name === name && !t.archived);
  if (!type) {
    try {
      const r = await adminApi('/api/admin/score-types', { method: 'POST', body: JSON.stringify({ name }) });
      type = r && r.scoreType;
      _scoreTypesCache = null;
    } catch (e) {
      showToast('新建积分类型失败：' + (e.message || '网络异常'), 'error');
      return;
    }
  }
  if (!type || !type.id) { showToast('积分类型创建失败', 'error'); return; }
  const cols = (window._payoutCustomCache || []).slice();
  if (cols.some(c => c.scoreTypeId === type.id)) { showToast(`「${type.name}」已经在奖励表里了`, 'warning'); return; }
  cols.push({ id: 'cr_' + Date.now().toString(36), name: type.name, scoreTypeId: type.id, values: new Array(places).fill(0) });
  window._payoutCustomCache = cols;
  updatePayoutTable();
  showToast(`已添加积分列「${type.name}」（计入独立榜单）`, 'success');
}

function cachePayoutVal() {
  const inputs = document.querySelectorAll('#ct_payoutTable input[data-idx]');
  const tickets = [], monthly = [], points = [];
  const customCols = (window._payoutCustomCache || []);
  inputs.forEach(inp => {
    const idx = parseInt(inp.dataset.idx, 10);
    const val = parseInt(inp.value, 10) || 0;
    const field = inp.dataset.field;
    if (field === 'tickets') tickets[idx] = val;
    else if (field === 'monthly') monthly[idx] = val;
    else if (field === 'points') points[idx] = val;
    else if (field === 'custom') {
      const cid = inp.dataset.cid;
      const col = customCols.find(c => c.id === cid);
      if (col) {
        if (!Array.isArray(col.values)) col.values = [];
        col.values[idx] = val;
      }
    }
  });
  window._payoutTicketsCache = tickets;
  window._payoutMonthlyTicketsCache = monthly;
  window._payoutPointsCache = points;
  window._payoutCustomCache = customCols;
  window._payoutEdited = true;
}

// 自定义盲注结构（命名/保存/复用，localStorage 持久化） =======
function getCustomStructures() {
  try { return JSON.parse(localStorage.getItem('poker_custom_structures') || '[]'); } catch (e) { return []; }
}
function saveCustomStructures(list) {
  localStorage.setItem('poker_custom_structures', JSON.stringify(list));
}

// 赛事模板（保存/快速创建，localStorage 持久化） =======
function getTournamentTemplates() {
  try { return JSON.parse(localStorage.getItem('poker_tournament_templates') || '[]'); } catch (e) { return []; }
}
function saveTournamentTemplates(list) {
  localStorage.setItem('poker_tournament_templates', JSON.stringify(list));
}

// 分界级别联动：更新前/后段时长的标签文案
function updateLateStartLabels() {
  const v = Math.max(2, parseInt(document.getElementById('ct_late_start').value) || 11);
  const e = document.getElementById('earlyLevelLabel');
  const l = document.getElementById('lateLevelLabel');
  if (e) e.textContent = v - 1;
  if (l) l.textContent = v;
}

// 盲注结构下拉切换：custom_new → 打开编辑器，其余正常预览
function onStructureSelect() {
  const sel = document.getElementById('ct_structure');
  const v = sel.value;
  if (v === 'custom_new') {
    openCustomStructureEditor();
    sel.value = window._prevStructureValue || 't30k';
    updateStructurePreview();
    return;
  }
  window._prevStructureValue = v;
  updateStructurePreview(true);
}

// 重建结构下拉（保存自定义后调用），并选中指定值
// applySuggestions=true 时套用选中结构的建议起始筹码与级别时长（切换赛事类型时使用）
function rebuildStructureSelect(selectedValue, applySuggestions) {
  const sel = document.getElementById('ct_structure');
  if (!sel) return;
  const type = (document.getElementById('ct_type') || {}).value || 'daily';
  const isEntertainment = type.startsWith('entertainment');
  const presets = isEntertainment ? ENTERTAINMENT_STRUCTURES : BLIND_STRUCTURES;
  const customs = getCustomStructures();
  let opts = buildStructureOptionsHtml(presets, selectedValue || sel.value, isEntertainment);
  customs.forEach(c => {
    opts += `<option value="custom_${c.id}">${escapeHtml(c.name)}（自定义）</option>`;
  });
  opts += `<option value="custom_new">✚ 新建自定义结构…</option>`;
  sel.innerHTML = opts;
  sel.value = selectedValue || sel.value;
  window._prevStructureValue = sel.value;
  updateStructurePreview(applySuggestions === true);
}

// 打开自定义结构编辑器（以当前选中结构为起点）
function openCustomStructureEditor() {
  const key = document.getElementById('ct_structure').value;
  let levels = [];
  let name = '';
  window._pendingCustomId = null;
  if (key && key.startsWith('custom_') && key !== 'custom_new') {
    const c = getCustomStructures().find(x => x.id === key.slice(7));
    if (c) { levels = c.levels.map(l => ({ ...l })); name = c.name; window._pendingCustomId = c.id; }
  } else if (key === 'custom_new' && window._pendingCustomStructure) {
    levels = window._pendingCustomStructure.levels.map(l => ({ ...l }));
    name = window._pendingCustomStructure.name || '';
  } else if (getStructure(key)) {
    const src = getStructure(key);
    levels = src.levels.map(l => ({ ...l }));
  } else {
    levels = [200, 400, 600, 800, 1200, 1600, 2400, 3200, 5000, 8000].map((bb, i) => ({ name: 'Level ' + (i + 1), sb: Math.round(bb / 2), bb, ante: bb }));
  }
  showModal('自定义盲注结构', customEditorHtml(name, levels), `
    <button class="btn" onclick="closeModal()">取消</button>
    <button class="btn btn-primary" onclick="saveCustomStructure()">保存结构</button>
  `);
}

function customEditorHtml(name, levels) {
  const rows = levels.map((lv, i) => `
    <tr>
      <td>${i + 1}</td>
      <td><input class="input input-sm cbs-sb" type="number" value="${lv.sb}" min="1"></td>
      <td><input class="input input-sm cbs-bb" type="number" value="${lv.bb}" min="1"></td>
      <td><input class="input input-sm cbs-ante" type="number" value="${lv.ante || 0}" min="0"></td>
      <td><button class="btn btn-sm btn-danger" onclick="removeCustomLevelRow(this)">&#10005;</button></td>
    </tr>`).join('');
  return `
    <div class="form-group">
      <label class="form-label">结构名称</label>
      <input class="input" id="cbs_name" placeholder="例如: 闪电快赛 / 慢速深筹" value="${escapeAttr(name)}">
    </div>
    <div style="margin:12px 0 6px;font-size:13px;color:var(--color-text-dim);">级别表（小盲 / 大盲 / 前注，保存后可在下拉中直接选用）</div>
    <div style="max-height:46vh;overflow:auto;">
      <table class="data-table" id="cbsTable">
        <thead><tr><th>级别</th><th>小盲</th><th>大盲</th><th>前注</th><th></th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
    <button class="btn btn-sm" style="margin-top:10px;" onclick="addCustomLevelRow()">&#10133; 添加级别</button>
  `;
}

function addCustomLevelRow() {
  const tbody = document.querySelector('#cbsTable tbody');
  if (!tbody) return;
  const rows = tbody.querySelectorAll('tr');
  const last = rows[rows.length - 1];
  const lastSb = last ? parseInt((last.querySelector('.cbs-sb') || {}).value) || 0 : 200;
  const lastBb = last ? parseInt((last.querySelector('.cbs-bb') || {}).value) || 0 : 400;
  const i = tbody.children.length + 1;
  const row = document.createElement('tr');
  row.innerHTML = `<td>${i}</td>
    <td><input class="input input-sm cbs-sb" type="number" value="${lastSb * 2}" min="1"></td>
    <td><input class="input input-sm cbs-bb" type="number" value="${lastBb * 2}" min="1"></td>
    <td><input class="input input-sm cbs-ante" type="number" value="${lastBb * 2}" min="0"></td>
    <td><button class="btn btn-sm btn-danger" onclick="removeCustomLevelRow(this)">&#10005;</button></td>`;
  tbody.appendChild(row);
}

function removeCustomLevelRow(btn) {
  const tr = btn.closest('tr');
  if (tr) tr.remove();
}

function saveCustomStructure() {
  const nameEl = document.getElementById('cbs_name');
  const name = (nameEl ? nameEl.value : '').trim();
  if (!name) return showToast('请输入结构名称', 'error');
  const rows = document.querySelectorAll('#cbsTable tbody tr');
  const levels = [...rows].map((tr, i) => ({
    name: 'Level ' + (i + 1),
    sb: parseInt((tr.querySelector('.cbs-sb') || {}).value) || 0,
    bb: parseInt((tr.querySelector('.cbs-bb') || {}).value) || 0,
    ante: parseInt((tr.querySelector('.cbs-ante') || {}).value) || 0,
  }));
  if (levels.length < 3) return showToast('至少需要 3 个级别', 'error');
  const list = getCustomStructures();
  const startingStack = Math.max(10000, (levels[0].bb || 200) * 40);
  let savedId = window._pendingCustomId;
  if (savedId && list.some(c => c.id === savedId)) {
    const c = list.find(c => c.id === savedId);
    c.name = name; c.levels = levels; c.startingStack = startingStack;
  } else {
    savedId = 'cs_' + Date.now().toString(36);
    list.unshift({ id: savedId, name, levels, startingStack, createdAt: new Date().toISOString() });
  }
  saveCustomStructures(list);
  window._pendingCustomStructure = { name, levels, startingStack };
  closeModal();
  rebuildStructureSelect('custom_' + savedId, true);
  showToast('自定义结构已保存「' + name + '」', 'success');
}

// 管理自定义结构（使用 / 删除）
function manageCustomStructures() {
  const list = getCustomStructures();
  const rows = list.length ? list.map(c => `
    <div style="display:flex;justify-content:space-between;align-items:center;padding:10px 0;border-bottom:1px solid var(--color-border);">
      <div style="min-width:0;">
        <div style="font-weight:600;font-size:14px;">${escapeHtml(c.name)}</div>
        <div style="font-size:12px;color:var(--color-text-dim);margin-top:2px;">${c.levels.length} 级 · 起始筹码 ${(c.startingStack || 10000).toLocaleString()} · ${new Date(c.createdAt).toLocaleDateString('zh-CN')} 创建</div>
      </div>
      <div style="display:flex;gap:6px;flex-shrink:0;">
        <button class="btn btn-sm" onclick="useCustomStructure('${c.id}')">使用</button>
        <button class="btn btn-sm btn-danger" onclick="deleteCustomStructure('${c.id}')">删除</button>
      </div>
    </div>`).join('')
    : '<div class="empty-state"><div class="icon">&#128221;</div><div>还没有自定义结构，点击「&#10010; 新建自定义」创建</div></div>';
  showModal('自定义盲注结构', rows, '<button class="btn" onclick="closeModal()">关闭</button>');
}

function useCustomStructure(id) {
  const c = getCustomStructures().find(x => x.id === id);
  if (!c) return;
  closeModal();
  const sel = document.getElementById('ct_structure');
  if (sel) {
    sel.value = 'custom_' + id;
    window._prevStructureValue = sel.value;
    updateStructurePreview(true);
  }
}

function deleteCustomStructure(id) {
  const list = getCustomStructures().filter(x => x.id !== id);
  saveCustomStructures(list);
  showToast('自定义结构已删除', 'success');
  manageCustomStructures();
}

// 赛事模板 =======
// 由模板配置构造"伪比赛"对象，复用 tournamentFormHtml 预填表单
function buildPseudoTournament(config) {
  const preset = config.blindStructureKey ? BLIND_STRUCTURES[config.blindStructureKey] : null;
  const levels = config.customBlindStructure || (preset ? preset.levels : []);
  return {
    name: config.name || '',
    startTime: config.startTime || null,
    startingStack: config.startingStack || (preset ? preset.startingStack : 10000),
    blindStructure: levels,
    blindStructureName: config.blindStructureName || (preset ? preset.name : '自定义结构'),
    levelDuration: config.levelDuration,
    levelDurations: config.levelDurations,
    entryTickets: config.entryTickets,
    entryFee: config.entryFee,
    guarantee: config.guarantee,
    tableSize: config.tableSize,
    maxPlayers: config.maxPlayers,
    maxTables: config.maxTables,
    signupDeadlineMinutes: config.signupDeadlineMinutes,
    lateRegLevels: config.lateRegLevels,
    breakInterval: config.breakInterval,
    breakDuration: config.breakDuration,
    rebuyEnabled: config.rebuyEnabled,
    rebuyTickets: config.rebuyTickets,
    rebuyMaxLevels: config.rebuyMaxLevels,
    rebuyMaxTimes: config.rebuyMaxTimes,
    addonEnabled: config.addonEnabled,
    addonTickets: config.addonTickets,
    addonStack: config.addonStack,
    addonMaxLevels: config.addonMaxLevels,
    addonMaxTimes: config.addonMaxTimes,
    payoutPlaces: config.payoutPlaces,
    type: config.type || 'daily',
    payoutTickets: config.payoutTickets,
    payoutMonthlyTickets: config.payoutMonthlyTickets,
    payoutPoints: config.payoutPoints,
    customRewards: config.customRewards || [],
    dynamicRewards: config.dynamicRewards !== undefined ? !!config.dynamicRewards : undefined,
    placesAuto: config.placesAuto !== undefined ? !!config.placesAuto : undefined,
    placesPct: config.placesPct !== undefined ? config.placesPct : undefined,
    rewardAuto: config.rewardAuto !== undefined ? !!config.rewardAuto : undefined,
    rewardPct: config.rewardPct !== undefined ? config.rewardPct : undefined,
    rewardPointsPer: config.rewardPointsPer !== undefined ? config.rewardPointsPer : undefined,
    rewardMinPlayers: config.rewardMinPlayers !== undefined ? config.rewardMinPlayers : undefined,
    rewardMinBasis: config.rewardMinBasis === 'tickets' ? 'tickets' : 'players',
  };
}

// 从模板载入：关闭当前弹窗，用模板配置重新打开创建弹窗（可再修改）
function applyTemplateFromModal() {
  const id = document.getElementById('ct_template').value;
  if (!id) return showToast('请先选择模板', 'error');
  const tp = getTournamentTemplates().find(x => x.id === id);
  if (!tp) return showToast('模板不存在', 'error');
  closeModal();
  showCreateTournamentModal(tp.config);
}

function applyTemplateById(id) {
  const tp = getTournamentTemplates().find(x => x.id === id);
  if (!tp) return;
  closeModal();
  showCreateTournamentModal(tp.config);
}

// 保存当前表单配置为模板
function saveTemplateFromForm() {
  const config = collectTournamentConfig();
  if (!config.name) return showToast('请先填写比赛名称', 'error');
  const tplName = (window.prompt('模板名称（用于下次快速创建）：', config.name + '（模板）') || '').trim();
  if (!tplName) return;
  const list = getTournamentTemplates();
  list.unshift({ id: 'tpl_' + Date.now().toString(36), name: tplName, createdAt: new Date().toISOString(), config });
  saveTournamentTemplates(list);
  showToast('已保存为模板「' + tplName + '」', 'success');
}

function manageTemplates() {
  const list = getTournamentTemplates();
  const rows = list.length ? list.map(tp => `
    <div style="display:flex;justify-content:space-between;align-items:center;padding:10px 0;border-bottom:1px solid var(--color-border);">
      <div style="min-width:0;">
        <div style="font-weight:600;font-size:14px;">${escapeHtml(tp.name)}</div>
        <div style="font-size:12px;color:var(--color-text-dim);margin-top:2px;">${new Date(tp.createdAt).toLocaleString('zh-CN')} 创建 · 完整赛事配置</div>
      </div>
      <div style="display:flex;gap:6px;flex-shrink:0;">
        <button class="btn btn-sm" onclick="applyTemplateById('${tp.id}')">载入</button>
        <button class="btn btn-sm" onclick="renameTemplate('${tp.id}')">重命名</button>
        <button class="btn btn-sm btn-danger" onclick="deleteTemplate('${tp.id}')">删除</button>
      </div>
    </div>`).join('')
    : '<div class="empty-state"><div class="icon">&#128221;</div><div>还没有模板，可在创建比赛时点击「存为模板」</div></div>';
  showModal('赛事模板管理', rows, '<button class="btn" onclick="closeModal()">关闭</button>');
}

function renameTemplate(id) {
  const tp = getTournamentTemplates().find(x => x.id === id);
  if (!tp) return;
  const name = (window.prompt('新模板名称：', tp.name) || '').trim();
  if (!name) return;
  const list = getTournamentTemplates();
  const i = list.findIndex(x => x.id === id);
  if (i >= 0) {
    list[i].name = name;
    saveTournamentTemplates(list);
  }
  showToast('模板已重命名', 'success');
  manageTemplates();
}

function deleteTemplate(id) {
  const list = getTournamentTemplates().filter(x => x.id !== id);
  saveTournamentTemplates(list);
  showToast('模板已删除', 'success');
  manageTemplates();
}

// 把现有赛事保存为模板（含完整盲注表与配置，下次可快速创建）
function saveTournamentAsTemplate(tid) {
  const t = Store.getTournament(tid);
  if (!t) return;
  const tplName = (window.prompt('模板名称：', t.name + '（模板）') || '').trim();
  if (!tplName) return;
  const config = {
    name: t.name,
    startTime: null,
    customBlindStructure: (t.blindStructure || []).map(l => ({ ...l })),
    blindStructureName: t.blindStructureName || '自定义结构',
    startingStack: t.startingStack || 10000,
    levelDuration: t.levelDuration || 1200,
    levelDurations: t.levelDurations || undefined,
    entryTickets: t.entryTickets != null ? t.entryTickets : 1,
    entryFee: t.entryFee || 0,
    guarantee: t.guarantee || 0,
    tableSize: t.tableSize || 9,
    maxPlayers: t.maxPlayers || 0,
    maxTables: t.maxTables || 0,
    signupDeadlineMinutes: t.signupDeadlineMinutes || 0,
    lateRegLevels: t.lateRegLevels || 0,
    breakInterval: t.breakInterval || 4,
    breakDuration: t.breakDuration || 600,
    rebuyEnabled: !!t.rebuyEnabled,
    rebuyTickets: t.rebuyTickets || 1,
    rebuyMaxLevels: t.rebuyMaxLevels || 6,
    rebuyMaxTimes: t.rebuyMaxTimes || 0,
    addonEnabled: !!t.addonEnabled,
    addonTickets: t.addonTickets || 1,
    addonStack: t.addonStack || t.startingStack,
    addonMaxLevels: t.addonMaxLevels || 6,
    addonMaxTimes: t.addonMaxTimes !== undefined ? t.addonMaxTimes : 1,
    payoutPlaces: t.payoutPlaces || 0,
    type: t.type || 'daily',
    payoutTickets: t.payoutTickets || [],
    payoutMonthlyTickets: t.payoutMonthlyTickets || [],
    payoutPoints: t.payoutPoints || [],
    customRewards: t.customRewards || [],
  };
  const list = getTournamentTemplates();
  list.unshift({ id: 'tpl_' + Date.now().toString(36), name: tplName, createdAt: new Date().toISOString(), config });
  saveTournamentTemplates(list);
  showToast('已保存为模板「' + tplName + '」', 'success');
}

// 收集表单为配置对象（创建 / 编辑共用）
function collectTournamentConfig() {
  const key = document.getElementById('ct_structure').value;
  // 自定义结构来源：已保存的 custom_<id>，或暂存的新建结构 custom_new
  let customStruct = null;
  if (key && key.startsWith('custom_') && key !== 'custom_new') {
    customStruct = getCustomStructures().find(c => c.id === key.slice(7)) || null;
  } else if (key === 'custom_new') {
    customStruct = window._pendingCustomStructure || null;
  }
  const structure = (key && key !== '__custom' && key !== 'custom_new' && !key.startsWith('custom_')) ? getStructure(key) : null;
  const stackInputEl = document.getElementById('ct_startingStack');
  // 报名门票数：所有类型都允许 0（0 = 免费报名）
  const entryTicketsRaw = parseInt(document.getElementById('ct_entryTickets').value, 10);
  const entryTickets = Math.max(0, Number.isFinite(entryTicketsRaw) ? entryTicketsRaw : 0);
  const config = {
    name: document.getElementById('ct_name').value.trim(),
    // 赛事自定义标签（用户端赛事卡片直接展示）
    tags: (window._ctTagsCache || []).map(t => String(t).trim()).filter(Boolean).slice(0, 8),
    // 赛事特点（一句话亮点，如「深筹慢速 · 浮动奖池」，历史成绩卡片展示）
    features: (function() {
      const el = document.getElementById('ct_features');
      return el ? String(el.value || '').trim().slice(0, 40) : '';
    })(),
    // 起始筹码：表单显式值优先（管理员可覆盖结构建议值）
    startingStack: Math.max(1, parseInt(stackInputEl ? stackInputEl.value : 0, 10) || (structure ? structure.startingStack : (customStruct ? customStruct.startingStack : 10000))),
    startTime: (function() {
      const el = document.getElementById('ct_startTime');
      if (!el || !el.value) return null;
      const dt = new Date(el.value);
      return isNaN(dt.getTime()) ? null : dt.toISOString();
    })(),
    blindStructureKey: (key && key !== '__custom' && key !== 'custom_new' && !key.startsWith('custom_')) ? key : undefined,
    levelDuration: ((parseInt(document.getElementById('ct_duration_early').value) || 20)) * 60,
    levelDurations: {
      earlyDuration: (parseInt(document.getElementById('ct_duration_early').value) || 20) * 60,
      lateDuration: (parseInt(document.getElementById('ct_duration_late').value) || 20) * 60,
      lateLevelStart: Math.max(2, parseInt(document.getElementById('ct_late_start').value) || 11),
    },
    entryTickets: entryTickets,
    tableSize: parseInt(document.getElementById('ct_tableSize').value) || 9,
    maxPlayers: parseInt(document.getElementById('ct_maxPlayers').value) || 0,
    maxTables: parseInt(document.getElementById('ct_maxTables').value) || 0,
    signupDeadlineMinutes: parseInt(document.getElementById('ct_signupDeadline').value) || 0,
    lateRegLevels: parseInt(document.getElementById('ct_lateReg').value) || 0,
    breakInterval: parseInt(document.getElementById('ct_breakInterval').value) || 4,
    breakDuration: (parseInt(document.getElementById('ct_breakDuration').value) || 10) * 60,
    rebuyEnabled: document.getElementById('ct_rebuyEnabled').checked,
    rebuyTickets: Math.max(1, parseInt(document.getElementById('ct_rebuyTickets').value) || 1),
    rebuyMaxLevels: parseInt(document.getElementById('ct_rebuyMaxLevels').value) || 6,
    rebuyMaxTimes: parseInt(document.getElementById('ct_rebuyMaxTimes').value) || 0,
    addonEnabled: document.getElementById('ct_addonEnabled').checked,
    addonTickets: Math.max(1, parseInt(document.getElementById('ct_addonTickets').value) || 1),
    addonStack: parseInt(document.getElementById('ct_addonStack').value) || (structure ? structure.startingStack : 10000),
    addonMaxLevels: parseInt(document.getElementById('ct_addonMaxLevels').value) || 6,
    addonMaxTimes: parseInt(document.getElementById('ct_addonMaxTimes').value) || 0,
    payoutPlaces: Math.max(0, parseInt(document.getElementById('ct_payoutPlaces').value) || 0),
    type: document.getElementById('ct_type') ? document.getElementById('ct_type').value : 'daily',
    dynamicRewards: !!((document.getElementById('ct_dynamicRewards') || {}).checked),
    // 通用双模式奖励：两维独立
    placesAuto: (document.getElementById('ct_placesAuto') || {}).value === '1',
    placesPct: parseInt((document.getElementById('ct_placesPct') || {}).value, 10) || 15,
    rewardAuto: (document.getElementById('ct_rewardAuto') || {}).value === '1',
    rewardPct: parseInt((document.getElementById('ct_rewardPct') || {}).value, 10) || 20,
    // 动态奖励触发门槛：报名 ≥ 该人数才启用动态；未达到按下方固定奖励表执行（默认 20）
    rewardMinPlayers: (function() {
      const el = document.getElementById('ct_rewardMinPlayers');
      const v = el ? el.value : '';
      return (v !== undefined && v !== null && v !== '') ? Math.max(1, parseInt(v, 10) || 20) : 20;
    })(),
    // 触发依据：players=按报名人数 / tickets=按总票数（报名+Rebuy+Addon）
    rewardMinBasis: ((document.getElementById('ct_rewardMinBasis') || {}).value === 'tickets') ? 'tickets' : 'players',
    // 动态奖励内容：积分 = 每张奖励门票折算 N 分（0 = 只发门票；动态奖励不发放月票）
    rewardPointsPer: (function() {
      const el = document.getElementById('ct_rewardPointsPer');
      const v = el ? el.value : '';
      return (v !== undefined && v !== null && v !== '') ? Math.max(0, parseInt(v, 10) || 0) : 20;
    })(),
  };
  // 手动奖励表始终作为「固定奖励」保存：动态未达标时按此执行；达标后由 Store 按动态计算覆盖展示。
  // 多门店：举办门店（有下拉时才写；单店部署保持 undefined，不覆盖既有 storeId）
  const _ctStoreEl = document.getElementById('ct_store');
  if (_ctStoreEl && _ctStoreEl.value) config.storeId = _ctStoreEl.value;
  config.payoutTickets = (window._payoutTicketsCache || []).map(v => Math.max(0, parseInt(v, 10) || 0));
  config.payoutMonthlyTickets = (window._payoutMonthlyTicketsCache || []).map(v => Math.max(0, parseInt(v, 10) || 0));
  config.payoutPoints = (window._payoutPointsCache || []).map(v => Math.max(0, parseInt(v, 10) || 0));
  config.customRewards = (window._payoutCustomCache || []).map(c => {
    const row = {
      id: c.id || ('cr_' + Date.now().toString(36)),
      name: String(c.name || '自定义').trim(),
      values: (c.values || []).map(v => Math.max(0, parseInt(v, 10) || 0)),
    };
    // 自定义积分列：保留 scoreTypeId，服务端据此计入「独立榜单」而非普通自定义奖励
    if (c.scoreTypeId) row.scoreTypeId = String(c.scoreTypeId);
    return row;
  });
  // 特殊奖品（文字）：仅记录 + 由管理员手动发放，不参与自动发奖
  config.specialPrizes = (window._specialPrizesCache || [])
    .map(x => ({ place: Math.max(1, parseInt(x && x.place, 10) || 1), prize: String((x && x.prize) || '').trim().slice(0, 120) }))
    .filter(x => x.prize);
  // 「大师分」列只属于大师赛：其它类型保存时剔除（避免在日赛/周赛里发放大师分）
  if (config.type !== 'master') {
    config.customRewards = config.customRewards.filter(c => c.scoreTypeId !== MASTER_SCORE_TYPE_ID);
  }
  // 自定义结构：写入盲注表与名称/起始筹码（预设结构由 createTournament 生成）
  if (customStruct) {
    config.customBlindStructure = customStruct.levels;
    config.blindStructureName = customStruct.name;
    config.startingStack = customStruct.startingStack || 10000;
  } else if (structure) {
    config.blindStructureName = structure.name;
    config.startingStack = structure.startingStack;
  }
  // 编辑保持当前自定义结构：从比赛对象读取盲注表（不依赖全局残留缓存）
  if (key === '__custom') {
    const t = editingTournamentId ? Store.getTournament(editingTournamentId) : null;
    if (t && Array.isArray(t.blindStructure) && t.blindStructure.length) {
      config.customBlindStructure = t.blindStructure;
      config.blindStructureName = t.blindStructureName || '自定义结构';
      config.startingStack = t.startingStack;
    }
  }
  return config;
}

function createTournamentFromForm() {
  const config = collectTournamentConfig();
  if (!config.name) {
    showToast('请输入比赛名称', 'error');
    return;
  }

  const tournament = Store.createTournament(config);
  currentTournamentId = tournament.id;
  logLocalOp('create_tournament', `创建比赛「${config.name}」（类型 ${config.type} · 起始 ${config.startingStack || 0} 筹码）`, config.name);
  closeModal();
  showToast('比赛创建成功', 'success');
  Store.broadcastUpdate(tournament.id);
  navigateTo('dashboard');
}

// 保存编辑（仅未开始）
function submitEditTournament() {
  if (!editingTournamentId) return;
  const config = collectTournamentConfig();
  if (!config.name) {
    showToast('请输入比赛名称', 'error');
    return;
  }
  // 保持当前自定义结构时，不传盲注切换字段
  if (config.blindStructureKey === undefined) {
    delete config.blindStructureKey;
  }

  const result = Store.editTournament(editingTournamentId, config);
  if (!result) {
    showToast('比赛不存在', 'error');
    return;
  }
  if (result.error) {
    showToast(result.error, 'error');
    return;
  }

  const tid = editingTournamentId;
  currentTournamentId = tid;
  editingTournamentId = null;
  logLocalOp('edit_tournament', `编辑比赛「${config.name}」`, config.name);
  closeModal();
  showToast('比赛信息已更新', 'success');
  Store.broadcastUpdate(tid);
  navigateTo('dashboard');
}

// 当前比赛控制 =======
function renderTournamentControl(headerActions, mainBody) {
  if (!headerActions || !mainBody) return;

  const t = Store.getActiveTournament();
  if (!t) {
    headerActions.innerHTML = '';
    mainBody.innerHTML = `
      <div class="empty-state">
        <div class="icon">&#127183;</div>
        <div class="title">未选中比赛</div>
        <div style="margin-bottom: 16px;">请先在赛事总览中选择或创建一场比赛</div>
        <button class="btn btn-primary" onclick="navigateTo('dashboard')">前往赛事总览</button>
      </div>`;
    return;
  }

  headerActions.innerHTML = `
    ${t.status === 'finished' ? '' : `<button class="btn btn-primary" onclick="showSignupModal()">&#127881; 会员报名</button>`}
    <button class="btn" onclick="showExportModal('${t.id}')">&#128190; 导出结果</button>
    <button class="btn" onclick="window.open('screen.html?id=${t.id}', '_blank')">&#128250; 打开大屏</button>
    <button class="btn btn-success" onclick="openScreenFullscreen('${t.id}')">&#128251; 投屏模式</button>
  `;

  const stats = Store.getTournamentStats(t.id);
  const blinds = Store.getCurrentBlinds(t.id);
  const remaining = Store.getRemainingTime(t.id);
  const statusBadge = getStatusBadge(t.status);

  // 休息状态指示
  const breakIndicator = t.isOnBreak
    ? '<span class="badge badge-paused" style="margin-left: 8px;">休息中</span>'
    : '';

  // Rebuy 阶段指示
  const rebuyIndicator = stats.inRebuyPeriod
    ? '<span class="badge badge-running" style="margin-left: 8px;">Rebuy 阶段</span>'
    : '';

  // 控制面板
  const cpTypeLabel = ADMIN_TOURNAMENT_TYPE_LABELS[t.type] || '日赛';
  const cpTypeClass = t.type && t.type.startsWith('entertainment') ? 'type-entertainment' : 'type-regular';
  let controlHtml = `
    <div class="control-panel">
      <div class="cp-header">
        <div>
          <div style="font-size: 20px; font-weight: 600; display:flex; align-items:center; gap:10px; flex-wrap:wrap;">
            ${escapeHtml(t.name)}
            <span class="tc-type-badge ${cpTypeClass}">${escapeHtml(cpTypeLabel)}</span>
          </div>
          <div style="color: var(--color-text-dim); margin-top: 4px; font-size: 13px;">
            ${escapeHtml(t.blindStructureName || '自定义结构')} | 起始筹码: ${t.startingStack.toLocaleString()} | 报名需门票 ${entryTicketsLabel(t)}
            ${stats.duration > 0 ? ' | 已进行: ' + formatDuration(stats.duration) : ''}
          </div>
        </div>
        <div>${statusBadge}${breakIndicator}${rebuyIndicator}</div>
      </div>
      <div class="cp-controls">
  `;

  if (t.status === 'pending') {
    controlHtml += `
      <button class="btn btn-success btn-lg" onclick="startCurrentTournament()">&#9654; 开始比赛</button>
      <button class="btn" onclick="showEditTournamentModal('${t.id}')">&#9998; 编辑比赛</button>
    `;
  } else if (t.status === 'running') {
    controlHtml += `
      <button class="btn btn-warning" onclick="pauseCurrentTournament()">&#10073;&#10073; 暂停</button>
      <button class="btn" onclick="prevLevelCurrent()">&#9664; 上一级</button>
      <button class="btn" onclick="nextLevelCurrent()">&#9654; 下一级</button>
      <button class="btn" onclick="fastForwardCurrent(15)" title="倒计时快进 15 秒">&#9193; +15s</button>
      <button class="btn" onclick="resetTimerCurrent()">&#8634; 重置倒计时</button>
      <button class="btn btn-danger" onclick="finishCurrentTournament()">&#9724; 结束比赛</button>
    `;
  } else if (t.status === 'paused') {
    controlHtml += `
      <button class="btn btn-success" onclick="resumeCurrentTournament()">&#9654; 继续</button>
      <button class="btn" onclick="prevLevelCurrent()">&#9664; 上一级</button>
      <button class="btn" onclick="nextLevelCurrent()">&#9654; 下一级</button>
      <button class="btn" onclick="fastForwardCurrent(15)" title="倒计时快进 15 秒">&#9193; +15s</button>
      <button class="btn" onclick="resetTimerCurrent()">&#8634; 重置倒计时</button>
      <button class="btn btn-danger" onclick="finishCurrentTournament()">&#9724; 结束比赛</button>
    `;
  } else if (t.status === 'finished') {
    controlHtml += `<span style="color: var(--color-gold); font-weight:600;">&#127942; 比赛已结束</span>`;
  }

  controlHtml += `</div></div>`;

  // 结束赛事：展示比赛记录与最终结果（排名/奖励/ITM）
  let finishedResultsHtml = '';
  if (t.status === 'finished') {
    const standings = Store.getFinalStandings(t.id);
    const finishedAt = t.finishedAt ? new Date(t.finishedAt).toLocaleString('zh-CN') : '-';
    const startedAt = t.startedAt ? new Date(t.startedAt).toLocaleString('zh-CN') : '-';
    const champ = standings[0];
    const rows = standings.map(s => {
      const medal = s.position === 1 ? '🥇' : s.position === 2 ? '🥈' : s.position === 3 ? '🥉' : `#${s.position}`;
      // 奖励明细与服务器发奖同源（门票/月票/积分/自定义），不再用旧现金奖池 stats.payouts
      const rw = Store.computePlayerReward(t, s.position);
      const rwStr = [rw.tickets ? ('🎫' + rw.tickets) : '', rw.monthly ? ('🗓' + rw.monthly) : '', rw.points ? ('⭐' + rw.points) : '', ...rw.custom.map(c => escapeHtml(c.name || '奖励') + c.value)].filter(Boolean).join(' ') || '—';
      // 完赛状态显示名次口语：冠军 / 亚军 / 季军 / 第N名（不再笼统显示「进圈」）
      const itm = rw.inPayout ? '' : ((rw.custom.length || rw.tickets || rw.monthly || rw.points) ? '<span class="badge badge-pending" style="margin-left:6px;">获奖</span>' : '');
      const placeTitle = s.position === 1 ? '🏆 冠军' : s.position === 2 ? '🥈 亚军' : s.position === 3 ? '🥉 季军' : `第${s.position}名`;
      return `<tr>
        <td style="text-align:center;font-weight:700;color:var(--color-gold);">${medal}</td>
        <td>${escapeHtml(s.name)}</td>
        <td style="text-align:right;">${(s.stack || 0).toLocaleString()}</td>
        <td style="text-align:right;color:var(--color-gold);">${rwStr}</td>
        <td>${placeTitle}${itm}</td>
      </tr>`;
    }).join('');
    finishedResultsHtml = `
      <div class="control-panel">
        <div class="cp-header">
          <div style="font-size:16px;font-weight:600;">&#127942; 比赛结果（最终排名）</div>
          <div style="font-size:12px;color:var(--color-text-dim);">${startedAt} 开赛 · ${finishedAt} 结束 · 共 ${standings.length} 人参赛 · 冠军：${champ ? escapeHtml(champ.name) : '-'}</div>
        </div>
        <div style="overflow:auto;max-height:420px;">
          <table class="data-table"><thead><tr><th style="text-align:center;">名次</th><th>选手</th><th style="text-align:right;">筹码</th><th style="text-align:right;">奖励</th><th>状态</th></tr></thead><tbody>${rows}</tbody></table>
        </div>
      </div>`;
  }

  // 统计卡片
  let statsHtml = '<div class="stats-grid">';
  statsHtml += statCard('参赛人数', stats.totalPlayers, 'blue');
  statsHtml += statCard('剩余人数', stats.remainingPlayers, 'green');
  statsHtml += statCard('已淘汰', stats.eliminatedPlayers, '');
  statsHtml += statCard('当前桌数', stats.tableCount, '');
  statsHtml += statCard('平均筹码', stats.avgStack.toLocaleString(), '');
  statsHtml += statCard('重买入', stats.totalRebuys, '');
  statsHtml += statCard('附加买入', stats.totalAddons, '');
  statsHtml += statCard('ITM 名次', (t.payoutPlaces || 0), '');
  statsHtml += '</div>';

  // 桌位布局
  const layout = Store.getTableLayout(t.id);
  let tableLayoutHtml = '';
  if (layout.length > 0) {
    const size = t.tableSize || MAX_TABLE_SIZE_DEFAULT;
    tableLayoutHtml = `
      <div class="control-panel">
        <div class="cp-header">
          <div style="font-size: 16px; font-weight: 600;">桌位布局（每桌 ${size} 人）</div>
          <button class="btn btn-sm" onclick="rebalanceTablesAction('${t.id}')">&#8635; 重新并桌</button>
        </div>
        <div class="poker-table-layout">
    `;
    const rx = 42;
    const ry = 40;
    const step = 360 / size;
    for (const table of layout) {
      const seatsHtml = [];
      for (let sn = 1; sn <= size; sn++) {
        const p = table.players.find(x => x.seatNo === sn);
        // 座位布局：庄家(D)在上方中央；1 号位从 D 的右手侧开始，顺时针绕一圈，
        // 最后一个座位号落在 D 的左手侧（牌桌惯例：D 右起顺时针编号）
        const startAngle = -90 + step / 2;             // 起始角：顶部偏右（D 右手侧）
        const angleDeg = startAngle + (sn - 1) * step; // 顺时针递增
        const rad = angleDeg * Math.PI / 180;
        const left = 50 + rx * Math.cos(rad);
        const top = 50 + ry * Math.sin(rad);
        const style = `left:${left.toFixed(1)}%;top:${top.toFixed(1)}%;`;
        seatsHtml.push(p
          ? `<div class="poker-seat occupied" style="${style}" title="${escapeAttr(p.name)} ${p.stack.toLocaleString()}">
               <div class="poker-seat-no">${sn}</div>
               <div class="poker-seat-name">${escapeHtml(p.name)}</div>
               <div class="poker-seat-stack">${p.stack.toLocaleString()}</div>
             </div>`
          : `<div class="poker-seat empty" style="${style}"><div class="poker-seat-no">${sn}</div></div>`);
      }
      tableLayoutHtml += `
        <div class="poker-table-block">
          <div class="poker-table-title">第 ${table.tableNo} 桌 <span class="table-count">${table.players.length}/${size}</span></div>
          <div class="poker-table">
            <div class="poker-table-felt"></div>
            <div class="poker-dealer">D</div>
            ${seatsHtml.join('')}
          </div>
        </div>`;
    }
    tableLayoutHtml += '</div></div>';
  }

  // 筹码校验（结束赛事跳过：淘汰选手筹码已离场，必然有差额，无校验意义）
  let chipValidationHtml = '';
  if (stats.totalPlayers > 0 && t.status !== 'finished') {
    const chipDiffClass = stats.chipsDifference === 0 ? 'green' : (Math.abs(stats.chipsDifference) > stats.expectedChips * 0.05 ? 'red' : '');
    const chipDiffText = stats.chipsDifference === 0
      ? '筹码一致'
      : (stats.chipsDifference > 0 ? `多 ${stats.chipsDifference.toLocaleString()}` : `少 ${Math.abs(stats.chipsDifference).toLocaleString()}`);
    chipValidationHtml = `
      <div class="control-panel" style="padding: 12px 20px;">
        <div style="display: flex; justify-content: space-between; align-items: center;">
          <span style="font-size: 14px; color: var(--color-text-dim);">筹码校验</span>
          <span style="font-size: 14px;">
            实际: <strong>${stats.actualChips.toLocaleString()}</strong> / 应有: <strong>${stats.expectedChips.toLocaleString()}</strong>
            <span class="badge ${chipDiffClass === 'green' ? 'badge-playing' : chipDiffClass === 'red' ? 'badge-eliminated' : 'badge-pending'}" style="margin-left: 8px;">${chipDiffText}</span>
          </span>
        </div>
      </div>
    `;
  }

  // 当前盲注信息（与大屏/选手端保持一致：休息时 currentLevel 已推进到休息后级别，直接显示 blinds.current）
  const timerColor = t.isOnBreak ? 'var(--color-orange)' : 'var(--color-green)';
  const displayLevel = blinds.current;
  const levelDisplay = t.isOnBreak ? ('休息后 ' + (displayLevel ? displayLevel.name : '最终级别')) : (displayLevel ? displayLevel.name : '-');
  const sbDisplay = displayLevel.sb.toLocaleString();
  const bbDisplay = displayLevel.bb.toLocaleString();
  const anteDisplay = (displayLevel.ante || 0).toLocaleString();

  let blindHtml = `
    <div class="control-panel">
      <div class="cp-header">
        <div style="font-size: 16px; font-weight: 600;">${t.isOnBreak ? '休息中' : '当前盲注信息'}</div>
      </div>
      <div style="display: flex; gap: 30px; align-items: center; justify-content: center; padding: 20px; flex-wrap: wrap;">
        <div style="text-align: center;">
          <div style="font-size: 14px; color: var(--color-text-dim);">级别</div>
          <div style="font-size: 32px; font-weight: 800; color: ${t.isOnBreak ? 'var(--color-orange)' : 'var(--color-gold)'};">${levelDisplay}</div>
        </div>
        <div style="text-align: center;">
          <div style="font-size: 14px; color: var(--color-text-dim);">小盲 / 大盲</div>
          <div style="font-size: 32px; font-weight: 800;">${sbDisplay} / ${bbDisplay}</div>
        </div>
        <div style="text-align: center;">
          <div style="font-size: 14px; color: var(--color-text-dim);">前注</div>
          <div style="font-size: 32px; font-weight: 800; color: var(--color-orange);">${anteDisplay}</div>
        </div>
        <div style="text-align: center;">
          <div style="font-size: 14px; color: var(--color-text-dim);">倒计时</div>
          <div style="font-size: 32px; font-weight: 800; color: ${timerColor};">${formatTime(remaining)}</div>
        </div>
      </div>
    </div>
  `;

  // 奖励圈（按本场比赛实际设置的奖励发放，不杜撰任何现金奖金）
  let payoutHtml = '<div class="control-panel"><div class="cp-header"><div style="font-size: 16px; font-weight: 600;">奖励圈（本场奖励明细）</div></div>';
  payoutHtml += rewardCircleTableHtml(t);
  payoutHtml += '</div>';

  mainBody.innerHTML = controlHtml + statsHtml + finishedResultsHtml + chipValidationHtml + tableLayoutHtml + blindHtml + payoutHtml;
}

// 服务器 API（注册用户 / 自助报名数据） =======

// 从 WS 地址推导 HTTP API 地址：空值/127.0.0.1/localhost 按当前页面 origin 推导，局域网 IP 访问时不回连 127.0.0.1
function adminApiBase() {
  return Store.deriveHttpBase(Store.getSettings().syncServer);
}

// 获取手机可访问的服务器公共地址（局域网 IP）
// 优先用服务器 /api/qr/register 返回的地址（自动识别本机局域网 IP，避免 localhost 扫码打不开）
let __publicBasePromise = null;
function getPublicBaseUrl() {
  if (!__publicBasePromise) {
    __publicBasePromise = (async () => {
      try {
        const data = await adminApi('/api/qr/register');
        if (data && data.host) return 'http://' + data.host;
      } catch (e) { /* 服务器未连接，走兜底 */ }
      // 兜底：当前页面所在主机（管理后台本身从服务器加载，location.host 通常正确）
      return location.protocol + '//' + (location.host || 'localhost:9090');
    })().catch(() => location.protocol + '//' + (location.host || 'localhost:9090'));
    // 服务器地址变化时允许重新获取
    setTimeout(() => { __publicBasePromise = null; }, 60000);
  }
  return __publicBasePromise;
}

// 服务器是否已连接（用于会员页提示）
function isServerConnected() {
  return SyncManager.isWSConnected();
}

// 整页重载闸门：任何后台请求失败都不得触发 reload 循环（60 秒内最多一次），
// 会话失效一律改为「就地显示登录层」，浏览器不再出现反复刷新的观感。
// 整页重载的唯一出口：全站只允许在这里触发重载，便于审计与抑制
function reloadNow() { location.reload(); }
let __lastHardReloadAt = 0;
function safeReload(reason) {
  const now = Date.now();
  if (now - __lastHardReloadAt < 60000) {
    console.warn('[reload 已抑制]' + (reason || ''), new Date().toISOString());
    return false;
  }
  __lastHardReloadAt = now;
  reloadNow();
  return true;
}

// 通用服务器 API 请求
async function adminApi(path, options) {
  const base = adminApiBase();
  const headers = { 'Content-Type': 'application/json' };
  // 公网部署 API Key 鉴权：window.__POKER_API_KEY__ 由服务器注入到页面
  const _k = (typeof window !== 'undefined') && window.__POKER_API_KEY__;
  if (_k) headers['X-API-Key'] = _k;
  // 管理接口自动附带管理员 token（登录态）
  const adminToken = localStorage.getItem('poker_admin_token');
  // 标记「管理员查看」，服务端据此返回完整档案（手机号/邮箱/账号名）；普通接口忽略该头
  if (adminToken && path.startsWith('/api/')) headers['x-admin-token'] = adminToken;
  if (options && options.headers) Object.assign(headers, options.headers);
  const res = await fetch(base + path, {
    ...(options || {}),
    headers,
  });
  let data = {};
  try { data = await res.json(); } catch (e) {}
  if (res.status === 401 && path.startsWith('/api/admin/') && path !== '/api/admin/verify') {
    // 会话失效 → 清除本地 token 并就地弹回登录层（不刷新页面，避免后台请求把页面刷个不停）
    // 恢复备份期间例外：401 是「备份里的新密钥尚未被本页采用」导致的，刷新页面即恢复
    if (!__restoreInFlight) {
      localStorage.removeItem('poker_admin_token');
      showLoginOverlaySafely();
    }
  }
  if (!res.ok) {
    const err = new Error(data.error || '服务器请求失败');
    err.status = res.status;
    // 服务端要求超管二次身份验证时透传标记，供「功能开关类」保存逻辑自动补验证后重试
    err.needSuperAuth = data.needSuperAuth === true;
    throw err;
  }
  return data;
}

// 「功能开关类」敏感保存（邮件服务 / 短信验证码服务 / 充值·支付 / 大额告警）统一入口：
// 服务端规则为「仅 关闭→开启 免验证；已开启后再关闭或改参数需超管二次身份验证」。
// 这里不重复实现该规则，而是让服务端判定：收到 403 needSuperAuth 时弹验证窗取一次性票据并重发一次。
// 用户取消验证时返回 null，调用方据此静默中止（不弹错误提示）。
async function adminApiWithSuperAuth(path, options, actionLabel) {
  try {
    return await adminApi(path, options);
  } catch (e) {
    if (!e.needSuperAuth) throw e;
    let ticket;
    try { ticket = (await requireSuperAuth(actionLabel || '修改该配置')).superTicket; }
    catch (e2) { return null; }
    const opts = Object.assign({}, options || {});
    opts.headers = Object.assign({}, (options && options.headers) || {}, { 'x-super-ticket': ticket });
    return await adminApi(path, opts);
  }
}

// 获取注册用户列表（服务器账号体系）
async function fetchServerUsers() {
  const data = await adminApi(withStoreQuery('/api/admin/users'));
  return data.users || [];
}

// 显示"扫码注册 / 扫码登录"二维码弹窗
async function showQRRegisterModal() {
  // 用服务器返回的公共地址（局域网 IP），避免 localhost 导致手机扫码打不开
  const base = await getPublicBaseUrl();
  const registerUrl = base + '/user/register';
  let qrImg = '';
  try {
    if (typeof qrcode === 'function') {
      const qr = qrcode(0, 'M');
      qr.addData(registerUrl);
      qr.make();
      qrImg = `<img src="${qr.createDataURL(8, 6)}" style="width: 200px; height: 200px; display: block;">`;
    }
  } catch (e) {
    console.error('二维码生成失败:', e);
  }

  showModal({
    title: '选手扫码注册 / 登录',
    body: `
      <div style="text-align: center; margin-bottom: 16px;">
        <div style="background: #fff; padding: 12px; border-radius: 12px; display: inline-block; box-shadow: 0 2px 10px rgba(0,0,0,.3);">
          ${qrImg || '<div style="width:200px;height:200px;display:flex;align-items:center;justify-content:center;color:var(--color-text-dim);font-size:13px;">二维码生成失败</div>'}
        </div>
        <div style="margin-top: 10px; font-size: 13px; color: var(--color-text-dim);">
          选手用手机扫码后，即可注册账号 / 登录并自助报名<br>
          <span style="font-size: 12px;">提示：手机需与服务器在同一局域网</span>
        </div>
      </div>
      <div style="background: var(--color-bg-2); border-radius: 8px; padding: 10px 12px; font-size: 13px; color: var(--color-text-dim); word-break: break-all;">
        选手端地址：<code>${escapeHtml(base)}/</code>
      </div>
    `,
    footer: `<button class="btn" onclick="closeModal()">关闭</button>`,
  });
}

// 注册用户充值弹窗（超管可指定门店；店长由服务端强制本店）
function showServerRechargeModal(userId) {
  const users = window.__serverUsers || [];
  const u = users.find(x => x.id === userId);
  if (!u) return;
  showModal({
    title: `充值 - ${u.nickname}`,
    body: `
      <div class="form-row">
        <div class="form-group">
          <label class="form-label">用户</label>
          <div style="padding: 8px 0;">${escapeHtml(u.nickname)} (余额 ¥${u.balance || 0})</div>
        </div>
        <div class="form-group">
          <label class="form-label">充值金额 (¥)</label>
          <input class="input" type="number" id="srv_rm_amount" value="100" min="1" style="font-size: 18px;">
        </div>
      </div>
      ${storeSelectHtml('srv_rm_store')}
      <div class="form-row">
        <div class="form-group">
          <label class="form-label">备注 (选填)</label>
          <input class="input" id="srv_rm_note" placeholder="例如: 微信转账">
        </div>
      </div>
    `,
    footer: `
      <button class="btn" onclick="closeModal()">取消</button>
      <button class="btn btn-primary" onclick="serverRechargeFromForm('${userId}')">确认充值</button>
    `,
  });
}

async function serverRechargeFromForm(userId) {
  const amount = parseInt(document.getElementById('srv_rm_amount').value) || 0;
  const note = document.getElementById('srv_rm_note').value.trim();
  const storeId = storeSelectValue('srv_rm_store');
  if (amount <= 0) { showToast('请输入有效充值金额', 'error'); return; }
  try {
    await adminApi('/api/admin/recharge', {
      method: 'POST', body: JSON.stringify({ userId, amount, note, storeId }),
    });
    closeModal();
    showToast(`充值成功：+¥${amount}`, 'success');
    renderMemberManagement(document.getElementById('headerActions'), document.getElementById('mainBody'));
  } catch (e) {
    showToast(e.message, 'error');
  }
}

// 注册用户扣减余额弹窗（与充值对称：指定门店 + 金额，超额扣至 0）
function showServerDeductBalanceModal(userId) {
  const users = window.__serverUsers || [];
  const u = users.find(x => x.id === userId);
  if (!u) return;
  showModal({
    title: `扣余额 - ${u.nickname}`,
    body: `
      <div class="form-row">
        <div class="form-group">
          <label class="form-label">用户</label>
          <div style="padding: 8px 0;">${escapeHtml(u.nickname)} (余额 ¥${u.balance || 0})</div>
        </div>
        <div class="form-group">
          <label class="form-label">扣减金额 (¥)</label>
          <input class="input" type="number" id="srv_db_amount" value="10" min="1" style="font-size: 18px;">
        </div>
      </div>
      ${storeSelectHtml('srv_db_store')}
      <div class="form-row">
        <div class="form-group">
          <label class="form-label">备注 (选填)</label>
          <input class="input" id="srv_db_note" placeholder="例如: 线下消费 / 赛事结算扣减">
        </div>
      </div>
      <div class="bulk-hint" style="margin-top: 8px;">扣减会记录到该用户流水与后台操作日志；余额不足时自动扣至 0。</div>
    `,
    footer: `
      <button class="btn" onclick="closeModal()">取消</button>
      <button class="btn btn-warning" onclick="serverDeductBalanceFromForm('${userId}')">确认扣减</button>
    `,
  });
}

async function serverDeductBalanceFromForm(userId) {
  const amount = parseInt(document.getElementById('srv_db_amount').value) || 0;
  const note = document.getElementById('srv_db_note').value.trim();
  const storeId = storeSelectValue('srv_db_store');
  if (amount <= 0) { showToast('请输入有效扣减金额', 'error'); return; }
  try {
    const data = await adminApi('/api/admin/deduct-balance', {
      method: 'POST', body: JSON.stringify({ userId, amount, note, storeId }),
    });
    closeModal();
    showToast(`余额扣减成功：-¥${data.deducted}`, 'success');
    renderMemberManagement(document.getElementById('headerActions'), document.getElementById('mainBody'));
  } catch (e) {
    showToast(e.message, 'error');
  }
}

// 注册用户发门票弹窗
function showServerIssueTicketModal(userId, kind) {
  kind = kind === 'monthly' ? 'monthly' : (kind === 'champion' ? 'champion' : 'ticket');
  const users = window.__serverUsers || [];
  const u = users.find(x => x.id === userId);
  if (!u) return;
  const label = kind === 'monthly' ? '月票' : (kind === 'champion' ? '冠军卡' : '门票');
  const cur = kind === 'monthly' ? (u.monthlyTickets || 0) : (kind === 'champion' ? (u.championCards || 0) : (u.tickets || 0));
  showModal({
    title: `发放${label} - ${u.nickname}`,
    body: `
      <div class="form-row">
        <div class="form-group">
          <label class="form-label">用户</label>
          <div style="padding: 8px 0;">${escapeHtml(u.nickname)} (${label} ${cur} 张)</div>
        </div>
        <div class="form-group">
          <label class="form-label">${label}数量</label>
          <input class="input" type="number" id="srv_tm_count" value="1" min="1">
        </div>
      </div>
      <div class="form-row">
        <div class="form-group">
          <label class="form-label">备注 (选填)</label>
          <input class="input" id="srv_tm_note" placeholder="例如: 月卡赠送">
        </div>
      </div>
      ${kind === 'ticket' ? storeSelectHtml('srv_tm_store') : ''}
    `,
    footer: `
      <button class="btn" onclick="closeModal()">取消</button>
      <button class="btn btn-primary" onclick="serverIssueTicketFromForm('${userId}', '${kind}')">确认发放</button>
    `,
  });
}

async function serverIssueTicketFromForm(userId, kind) {
  kind = kind === 'monthly' ? 'monthly' : (kind === 'champion' ? 'champion' : 'ticket');
  const label = kind === 'monthly' ? '月票' : (kind === 'champion' ? '冠军卡' : '门票');
  const count = parseInt(document.getElementById('srv_tm_count').value) || 0;
  const note = document.getElementById('srv_tm_note').value.trim();
  const storeId = kind === 'ticket' ? storeSelectValue('srv_tm_store') : '';
  if (count <= 0) { showToast(`请输入有效${label}数量`, 'error'); return; }
  try {
    await adminApi('/api/admin/issue-ticket', {
      method: 'POST', body: JSON.stringify({ userId, count, note, kind, storeId }),
    });
    closeModal();
    showToast(`${label}发放成功：+${count} 张`, 'success');
    renderMemberManagement(document.getElementById('headerActions'), document.getElementById('mainBody'));
  } catch (e) {
    showToast(e.message, 'error');
  }
}

// 管理员手动扣减线上用户门票（数量自定义，备注选填；双重日志：用户流水 + 操作日志）
function showServerDeductTicketModal(userId, kind) {
  kind = kind === 'monthly' ? 'monthly' : (kind === 'champion' ? 'champion' : 'ticket');
  const users = window.__serverUsers || [];
  const u = users.find(x => x.id === userId);
  if (!u) return;
  const label = kind === 'monthly' ? '月票' : (kind === 'champion' ? '冠军卡' : '门票');
  const cur = kind === 'monthly' ? (u.monthlyTickets || 0) : (kind === 'champion' ? (u.championCards || 0) : (u.tickets || 0));
  showModal({
    title: `扣减${label} - ${u.nickname}`,
    body: `
      <div class="form-row">
        <div class="form-group">
          <label class="form-label">用户</label>
          <div style="padding: 8px 0;">${escapeHtml(u.nickname)} (<strong style="color: var(--color-gold);">${cur}</strong> 张${label})</div>
        </div>
        <div class="form-group">
          <label class="form-label">扣减数量</label>
          <input class="input" type="number" id="srv_dm_count" value="1" min="1" max="${cur}">
        </div>
      </div>
      <div class="form-row">
        <div class="form-group">
          <label class="form-label">备注 (选填)</label>
          <input class="input" id="srv_dm_note" placeholder="例如: 违规扣除 / 赛事调整">
        </div>
      </div>
      <div class="bulk-hint" style="margin-top: 8px;">扣减将记录到该用户流水与后台操作日志；票面不足时自动扣至 0。</div>
      ${kind === 'ticket' ? storeSelectHtml('srv_dm_store') : ''}
    `,
    footer: `
      <button class="btn" onclick="closeModal()">取消</button>
      <button class="btn btn-warning" onclick="serverDeductTicketFromForm('${userId}', '${kind}')">确认扣减</button>
    `,
  });
}

async function serverDeductTicketFromForm(userId, kind) {
  kind = kind === 'monthly' ? 'monthly' : (kind === 'champion' ? 'champion' : 'ticket');
  const count = parseInt(document.getElementById('srv_dm_count').value) || 0;
  const note = document.getElementById('srv_dm_note').value.trim();
  const storeId = kind === 'ticket' ? storeSelectValue('srv_dm_store') : '';
  if (count <= 0) { showToast('请输入有效扣减数量', 'error'); return; }
  try {
    const data = await adminApi('/api/admin/deduct-ticket', {
      method: 'POST', body: JSON.stringify({ userId, count, note, kind, storeId }),
    });
    closeModal();
    const label = kind === 'monthly' ? '月票' : (kind === 'champion' ? '冠军卡' : '门票');
    showToast(`${label}扣减成功：-${data.deducted} 张`, 'success');
    renderMemberManagement(document.getElementById('headerActions'), document.getElementById('mainBody'));
  } catch (e) {
    showToast(e.message, 'error');
  }
}

// 注册用户流水弹窗
async function showServerMemberTransactions(userId) {
  const users = window.__serverUsers || [];
  const u = users.find(x => x.id === userId);
  if (!u) return;
  try {
    const data = await adminApi('/api/admin/user-transactions?userId=' + encodeURIComponent(userId));
    const txs = data.transactions || [];
    let rowsHtml = '';
    if (txs.length === 0) {
      rowsHtml = '<tr><td colspan="6" style="text-align:center; color:var(--color-text-dim);">暂无流水记录</td></tr>';
    } else {
      for (const tx of txs) {
        rowsHtml += `
          <tr>
            <td style="color: var(--color-text-dim);white-space:nowrap;">${fmtDateTime(tx.createdAt)}</td>
            <td><span class="badge badge-pending">${txTypeMap[tx.type] || tx.type}</span></td>
            <td style="font-size:12px;">${escapeHtml(tx.operator || '系统')}</td>
            <td style="text-align:right;">${txAssetCell(tx)}</td>
            <td style="text-align:right;">${txMoneyCell(tx.amount || 0)}</td>
            <td style="color: var(--color-text-dim);">${escapeHtml(tx.desc || '')}</td>
          </tr>`;
      }
    }
    showModal({
      size: 'lg',
      title: `流水记录 - ${u.nickname}`,
      body: `
        <div class="tx-member-summary">
          <span>余额: <strong style="color: var(--color-gold);">¥${fmtMoney(u.balance || 0)}</strong></span>
          <span>门票: <strong>${u.tickets || 0} 张</strong></span>
          <span>月票: <strong>${u.monthlyTickets || 0} 张</strong></span>
          <span>冠军卡: <strong>${u.championCards || 0} 张</strong></span>
          <span>积分: <strong>${(u.stats && u.stats.points) || u.points || 0}</strong></span>
          <span>累计充值: <strong style="color: var(--color-green);">¥${fmtMoney(u.totalRecharge || 0)}</strong></span>
          ${isSuperAdminMe() ? `<button class="btn btn-sm btn-gold" onclick="exportUserTransactionsCSV('${u.id}')">&#128196; 导出该用户流水</button>` : ''}
        </div>
        <div class="tx-detail-scroll">
        <table class="data-table tx-detail-table">
          <thead><tr><th>时间</th><th>类型</th><th>操作人</th><th class="ta-right">资产变动</th><th class="ta-right">余额变动</th><th>说明</th></tr></thead>
          <tbody>${rowsHtml}</tbody>
        </table>
        </div>
      `,
      footer: `<button class="btn" onclick="closeModal()">关闭</button>`,
    });
  } catch (e) {
    showToast(e.message, 'error');
  }
}

// 导出单个线上用户全部流水 CSV
async function exportUserTransactionsCSV(userId) {
  if (!isSuperAdminMe()) { showToast('仅超级管理员可导出流水', 'warning'); return; }
  const users = window.__serverUsers || [];
  const u = users.find(x => x.id === userId);
  if (!u) return showToast('用户不存在', 'error');
  showToast('正在导出流水...', 'info');
  const esc = (v) => {
    const s = v === null || v === undefined ? '' : String(v);
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const data = await adminApi('/api/admin/transactions-export?userId=' + encodeURIComponent(userId) + (getCurrentStoreId() ? '&storeId=' + encodeURIComponent(getCurrentStoreId()) : ''));
  const rows = [['时间', '用户', '编号', '手机号', '类型', '门票(张)', '月票', '冠军卡', '积分', '金额(¥)', '说明']];
  for (const tx of data.rows || []) {
    const sp = txAssetSplit(tx);
    rows.push([fmtDateTime(tx.createdAt), tx.nickname, '#' + String(tx.memberNo || 0).padStart(7, '0'), tx.phone, txTypeMap[tx.type] || tx.type, sp[0] || '', sp[1] || '', sp[2] || '', sp[3] || '', (tx.amount || 0) !== 0 ? tx.amount : '', tx.desc || '']);
  }
  const csv = rows.map(r => r.map(esc).join(',')).join('\r\n');
  const blob = new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `流水报表_${u.nickname}_${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(url);
  showToast('流水报表已导出', 'success');
}

// 流水报表弹窗（按用户 / 日期范围 / 全部）
function showTransactionsReportModal() {
  if (!isSuperAdminMe()) { showToast('仅超级管理员可导出流水报表', 'warning'); return; }
  const users = window.__serverUsers || [];
  const userOptions = users.map(u =>
    `<option value="${u.id}">${escapeHtml(u.nickname)}（#${String(u.memberNo || 0).padStart(7, '0')}）</option>`
  ).join('');
  showModal({
    title: '导出流水报表',
    body: `
      <div class="form-group">
        <label class="form-label">选择用户</label>
        <select id="report_userId" class="input">
          <option value="">全部用户</option>
          ${userOptions}
        </select>
      </div>
      <div class="form-row">
        <div class="form-group">
          <label class="form-label">开始日期</label>
          <input type="date" class="input" id="report_from">
        </div>
        <div class="form-group">
          <label class="form-label">结束日期</label>
          <input type="date" class="input" id="report_to">
        </div>
      </div>
      <div class="bulk-hint" style="margin-top:8px;">
        选择单个用户 = 该用户全部流水；选择日期范围 = 该时段内所选用户（或全部）的流水。留空则不限。
      </div>
    `,
    footer: `
      <button class="btn" onclick="closeModal()">取消</button>
      <button class="btn btn-gold" onclick="submitTransactionsReport()">&#128196; 导出 CSV</button>
    `,
  });
}

async function submitTransactionsReport() {
  if (!isSuperAdminMe()) { showToast('仅超级管理员可导出流水报表', 'warning'); return; }
  const userId = document.getElementById('report_userId').value;
  const from = document.getElementById('report_from').value;
  const to = document.getElementById('report_to').value;
  closeModal();
  showToast('正在生成报表...', 'info');
  const esc = (v) => {
    const s = v === null || v === undefined ? '' : String(v);
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const q = new URLSearchParams();
  if (userId) q.set('userId', userId);
  if (from) q.set('from', from);
  if (to) q.set('to', to);
  if (getCurrentStoreId()) q.set('storeId', getCurrentStoreId());
  const data = await adminApi('/api/admin/transactions-export?' + q.toString());
  const rows = [['时间', '用户', '编号', '手机号', '类型', '门票(张)', '月票', '冠军卡', '积分', '金额(¥)', '说明']];
  for (const tx of data.rows || []) {
    const sp = txAssetSplit(tx);
    rows.push([fmtDateTime(tx.createdAt), tx.nickname, '#' + String(tx.memberNo || 0).padStart(7, '0'), tx.phone, txTypeMap[tx.type] || tx.type, sp[0] || '', sp[1] || '', sp[2] || '', sp[3] || '', (tx.amount || 0) !== 0 ? tx.amount : '', tx.desc || '']);
  }
  const csv = rows.map(r => r.map(esc).join(',')).join('\r\n');
  const blob = new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const scope = userId ? '单用户' : (from || to ? '日期范围' : '全部用户');
  a.href = url;
  a.download = `流水报表_${scope}_${from || ''}_${to || ''}_${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(url);
  showToast(`流水报表已导出（${data.count || 0} 条）`, 'success');
}

// 本地会员头像相关辅助函数（与选手端头像规则一致：dataURL / emoji / 首字母回退）
const ADMIN_PRESET_AVATARS = ['🤡','🐶','🐯','🐉','🐱','🐒','🦌','🦅','🦒','🐦','🦈','🦊','🌸','🌺','♠','♥','♦','♣','🎲','🎮'];

function isAdminSafeAvatarImg(avatar) {
  return !!(avatar && /^data:image\/(png|jpe?g|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(avatar));
}

function adminAvatarHtml(avatar, name, size = 32) {
  const isImg = isAdminSafeAvatarImg(avatar);
  const text = avatar && !isImg && avatar.length <= 20 ? avatar : (name || '?').charAt(0);
  if (isImg) {
    return `<img src="${avatar}" style="width:${size}px;height:${size}px;border-radius:50%;object-fit:cover;vertical-align:middle;" alt="">`;
  }
  return `<span style="display:inline-flex;width:${size}px;height:${size}px;border-radius:50%;align-items:center;justify-content:center;background:var(--color-bg-2);border:1px solid var(--color-border);font-size:${size <= 32 ? 14 : 24}px;font-weight:700;vertical-align:middle;">${escapeHtml(text)}</span>`;
}

function getAdminAvatarPickerHtml(selectedAvatar, prefix) {
  const preview = isAdminSafeAvatarImg(selectedAvatar)
    ? `<img src="${selectedAvatar}" style="width:48px;height:48px;border-radius:50%;object-fit:cover;">`
    : escapeHtml(selectedAvatar || '👤');
  const grid = ADMIN_PRESET_AVATARS.map(e => {
    const sel = e === selectedAvatar ? 'selected' : '';
    return `<div class="avatar-pick ${sel}" data-emoji="${escapeHtml(e)}" onclick="selectAdminAvatar(this, '${prefix}')" style="cursor:pointer;width:36px;height:36px;border-radius:50%;display:inline-flex;align-items:center;justify-content:center;border:2px solid ${sel ? 'var(--color-gold)' : 'transparent'};background:var(--color-bg-2);font-size:18px;margin:4px;">${e}</div>`;
  }).join('');
  return `
    <div id="${prefix}AvatarPicker" style="margin-bottom:12px;">
      <label class="form-label">头像</label>
      <div style="display:flex;align-items:center;gap:12px;margin-bottom:8px;">
        <div id="${prefix}AvatarPreview" style="width:48px;height:48px;border-radius:50%;display:flex;align-items:center;justify-content:center;background:var(--color-bg-2);border:1px solid var(--color-border);font-size:28px;">${preview}</div>
        <div>
          <button type="button" class="btn btn-sm" onclick="document.getElementById('${prefix}AvatarFile').click()">上传图片</button>
          <input type="file" id="${prefix}AvatarFile" accept="image/*" style="display:none;" onchange="handleAdminAvatarFile(this, '${prefix}')">
          <button type="button" class="btn btn-sm" onclick="clearAdminAvatar('${prefix}')">清除</button>
        </div>
      </div>
      <div style="display:flex;flex-wrap:wrap;gap:4px;">${grid}</div>
      <input type="hidden" id="${prefix}AvatarValue" value="${escapeAttr(selectedAvatar || '')}">
    </div>
  `;
}

function handleAdminAvatarFile(input, prefix) {
  const file = input.files && input.files[0];
  if (!file) return;
  if (file.size > 200 * 1024) { showToast('头像图片过大，请压缩后再上传（≤200KB）', 'error'); return; }
  const reader = new FileReader();
  reader.onload = e => {
    const dataUrl = e.target.result;
    if (!/^data:image\/(png|jpe?g|gif|webp);base64,/.test(dataUrl)) { showToast('不支持的图片格式', 'error'); return; }
    document.getElementById(prefix + 'AvatarValue').value = dataUrl;
    document.getElementById(prefix + 'AvatarPreview').innerHTML = `<img src="${dataUrl}" style="width:48px;height:48px;border-radius:50%;object-fit:cover;">`;
    document.querySelectorAll(`#${prefix}AvatarPicker .avatar-pick`).forEach(el => {
      el.style.borderColor = 'transparent';
      el.classList.remove('selected');
    });
  };
  reader.readAsDataURL(file);
}

function selectAdminAvatar(el, prefix) {
  const emoji = el.dataset.emoji;
  document.getElementById(prefix + 'AvatarValue').value = emoji;
  document.getElementById(prefix + 'AvatarPreview').innerHTML = escapeHtml(emoji);
  document.querySelectorAll(`#${prefix}AvatarPicker .avatar-pick`).forEach(e => {
    e.style.borderColor = 'transparent';
    e.classList.remove('selected');
  });
  el.style.borderColor = 'var(--color-gold)';
  el.classList.add('selected');
}

function clearAdminAvatar(prefix) {
  document.getElementById(prefix + 'AvatarValue').value = '';
  document.getElementById(prefix + 'AvatarPreview').innerHTML = '👤';
  document.querySelectorAll(`#${prefix}AvatarPicker .avatar-pick`).forEach(e => {
    e.style.borderColor = 'transparent';
    e.classList.remove('selected');
  });
}

// 行操作菜单（kebab ⋮）居中弹窗：items:[{label,cls?,onclick}]（onclick 为完整 js 语句），title 缺省「操作」
function rowMenuHtml(menuId, items, title) {
  const btns = items.map(it =>
    `<button class="btn btn-sm ${it.cls || ''}" onclick="${it.onclick}">${it.label}</button>`
  ).join('');
  const head = String(title || '操作');
  return `<div class="row-actions">` +
    `<button class="btn btn-sm row-actions-toggle" title="操作" onclick="toggleRowMenu(event,'${menuId}')">&#8942;</button>` +
    `<div class="row-menu" id="${menuId}">` +
      `<div class="row-menu-head">` +
        `<span class="row-menu-title">${escapeHtml(head)}</span>` +
        `<button class="row-menu-close" type="button" aria-label="关闭" onclick="closeRowMenu()">&times;</button>` +
      `</div>` +
      `<div class="row-menu-grid">${btns}</div>` +
      `<div class="row-menu-foot">` +
        `<button class="btn btn-sm" type="button" onclick="closeRowMenu()">关闭</button>` +
      `</div>` +
    `</div>` +
    `</div>`;
}

// 会员管理「一行一条」表格行；昵称单独一行（较大字号），账号/编号在下一行（较小字号）。
// o: { idPrefix, avatarHtml, topName, subLine, nameOnclick?, balance, tickets, monthly, champion, invites, tierHtml, menuHtml }
function memberRowHtml(o, u) {
  const topAttrs = o.nameOnclick ? ` onclick="${o.nameOnclick}"` : '';
  const topCls = o.nameOnclick ? ' class="mn-top mn-click"' : ' class="mn-top"';
  // 注册用户行挂上统计元数据：供「新增 / 活跃 / 启用 / 禁用 / 邮箱验证 / 通知」卡片点击后按行筛选
  const meta = u
    ? ` data-created="${escapeAttr(u.createdAt || '')}" data-login="${escapeAttr(u.lastLoginAt || u.createdAt || '')}"`
      + ` data-disabled="${u.disabled ? 1 : 0}" data-verified="${u.emailVerified ? 1 : 0}" data-notify="${notifyEnabledUser(u) ? 1 : 0}"`
    : '';
  return `
    <tr class="member-row"${meta}>
      <td class="member-name-cell">
        <div class="mn-avatar">${o.avatarHtml}</div>
        <div class="mn-text">
          <div${topCls}${topAttrs}>${o.topName}</div>
          <div class="mn-sub">${o.subLine}</div>
          ${o.storeLine || ''}
        </div>
      </td>
      <td class="mn-num mn-money">¥${(o.balance || 0).toLocaleString()}</td>
      <td class="mn-num">${o.tickets || 0}</td>
      <td class="mn-num">${o.monthly || 0}</td>
      <td class="mn-num">${o.champion || 0}</td>
      <td class="mn-num">${o.invites != null ? o.invites : '-'}</td>
      <td class="mn-tier">${o.tierHtml || '-'}</td>
      <td class="ta-right mn-actions">${o.menuHtml}</td>
    </tr>`;
}

let _openRowMenu = null;
// 半透明遮罩：手机端打开行菜单时显示，点遮罩即可关闭，确保菜单不被遮挡
function ensureRowMenuBackdrop() {
  let b = document.getElementById('rowMenuBackdrop');
  if (!b) {
    b = document.createElement('div');
    b.id = 'rowMenuBackdrop';
    b.className = 'row-menu-backdrop';
    b.addEventListener('click', closeRowMenu);
    document.body.appendChild(b);
  }
  return b;
}
function closeRowMenu() {
  const menu = _openRowMenu;
  if (menu) {
    menu.classList.remove('open');
    // 移回表格内的原位置（若原位置已被重渲染销毁则直接从文档移除，避免重复 id）
    const home = menu.__rowMenuHome;
    if (home) {
      menu.__rowMenuHome = null;
      if (document.contains(home)) home.appendChild(menu);
      else menu.remove();
    }
    _openRowMenu = null;
  }
  const ob = document.getElementById('rowMenuBackdrop');
  if (ob) ob.remove();
}
// 兜底：页面重渲染（如删除/禁用会员后重建表格）可能让挂在 body 的菜单变孤儿 → 清理，避免重复 id
function cleanupOrphanRowMenus(keep) {
  document.querySelectorAll('body > .row-menu').forEach(m => {
    if (m !== keep) m.remove();
  });
}
function toggleRowMenu(e, menuId) {
  e.stopPropagation();
  const menu = document.getElementById(menuId);
  if (!menu) return;
  if (_openRowMenu && _openRowMenu !== menu) { closeRowMenu(); }
  cleanupOrphanRowMenus(menu);
  if (menu.classList.contains('open')) {
    closeRowMenu();
    return;
  }
  menu.classList.add('open');
  _openRowMenu = menu;

  // iOS Safari：sticky 祖先会让 fixed 子元素相对单元格定位 → 打开时把菜单挂到 document.body，关闭时移回
  if (menu.parentNode !== document.body) {
    menu.__rowMenuHome = menu.parentNode;
    document.body.appendChild(menu);
  }

  // 统一居中弹窗：CSS 已写死 left:50%; top:50%; transform:translate(-50%,-50%)。
  // JS 只需重置可能残留的 inline 定位，并显示遮罩。
  menu.style.top = '';
  menu.style.left = '';
  menu.style.width = '';
  menu.style.transform = '';
  ensureRowMenuBackdrop();
}
// 点击空白处 / 点击菜单项后关闭菜单
document.addEventListener('click', closeRowMenu);

// ── 多门店（分店）状态与作用域 ─────────────────────────────
// 资产分两层：门店隔离资产（余额 / 门票，按 storeId 归属，仅本店可用）
// 与全局通用资产（月票 / 冠军卡 / 邀请函，不绑门店，任意门店可用）。
// currentStoreId='' 表示「全部门店」（仅超管）；店长固定为其绑定门店。
const CURRENT_STORE_KEY = 'poker_current_store';
let __storeList = [];      // 当前管理员可见门店（超管=全部；店长=其绑定门店）
let myStoreIds = [];       // 当前管理员绑定的门店（店长可多门店）
let currentStoreId = '';   // '' = 全部门店（仅超管可选）
function isStoreAdminMe() { return !isSuperAdminMe() && currentAdminRole === 'storeadmin'; }
function getCurrentStoreId() { return currentStoreId || ''; }
function storeNameOf(id) { const s = __storeList.find(x => x.id === id); return s ? s.name : ''; }
// 门店短名：去掉俱乐部名前缀/括号后缀，便于在表格与摘要里紧凑展示
// 例：「三角咀算力实验室（总店）」→「总店」；「城东旗舰店」→「城东旗舰店」
function shortStoreName(n) {
  const s = String(n || '').trim();
  const m = s.match(/^.*?[（(]([^）)]+)[）)]$/);
  if (m && m[1]) return m[1];
  return s || '门店';
}
// 门店展示名：主店名称建店时已自动带「（总店）」后缀，若旁边再叠一个「总店」标就重复
// （「三角咀算力实验室（总店） 总店」）。这里剥掉末尾的「（总店）」/「(总店)」，由独立的
// 「总店」标记承担该信息（顺带缩短名称，长名不再挤压/换行）。与选手端 web / 小程序同规则。
function storeDisplayName(n) {
  const s = String(n || '').trim();
  const stripped = s.replace(/[（(]\s*[总主]店\s*[)）]\s*$/, '').trim();
  return stripped || s;
}
// 会员列表「余额 / 门票」列头的门店语境：publicUser 给出的值是有门店口径的，必须标注是哪家店
//  · 店长 → 其绑定门店（值即本店）
//  · 超管选定某门店 → 该门店
//  · 超管「全部门店」 → 主店（并额外提示各店摘要/档案可见全部门店）
function memberStoreColTag() {
  if (isStoreAdminMe()) {
    const n = storeNameOf((myStoreIds || [])[0]);
    return n ? shortStoreName(n) : '本店';
  }
  const sid = getCurrentStoreId();
  if (sid) {
    const n = storeNameOf(sid);
    return n ? shortStoreName(n) : '所选门店';
  }
  const list = __storeList || [];
  if (list.length <= 1) return '';
  const main = list.find(s => s.isMain) || list[0];
  return shortStoreName(main.name) || '主店';
}
// 行内门店资产摘要（多门店且超管视角时展示）：避免「余额列只显示主店」被误读成用户就这么多钱
function storeAssetsLineHtml(u) {
  const list = Array.isArray(u && u.storeAssetList) ? u.storeAssetList : [];
  if (!list.length) return '';
  if ((__storeList || []).length <= 1) return '';
  if (isStoreAdminMe()) return ''; // 店长本来就只看本店，列头已标注，无需重复
  const nonZero = list.filter(s => (Number(s.balance) || 0) !== 0 || (Number(s.ticket) || 0) !== 0);
  const arr = nonZero.length ? nonZero : list.slice(0, 1);
  const parts = arr.slice(0, 3).map(s => {
    const nm = escapeHtml(shortStoreName(s.storeName || s.storeId));
    const b = (Number(s.balance) || 0).toLocaleString();
    return `${nm} ¥${b}·${s.ticket || 0}张`;
  });
  const more = arr.length > 3 ? ` 等 ${arr.length} 店` : '';
  const moreAll = list.length > arr.length ? `（共 ${list.length} 家门店）` : '';
  return `<div style="font-size:11px;color:var(--color-text-dim);margin-top:3px;line-height:1.6;white-space:normal;">🏬 ${parts.join(' ｜ ')}${more}${moreAll}</div>`;
}
// 给请求 URL 追加当前门店作用域（超管选「全部门店」时不追加）
function withStoreQuery(path) {
  const sid = getCurrentStoreId();
  if (!sid) return path;
  return path + (path.indexOf('?') >= 0 ? '&' : '?') + 'storeId=' + encodeURIComponent(sid);
}
// 表单默认门店：优先当前选中门店，其次第一个可用门店
function defaultFormStoreId() {
  return getCurrentStoreId() || myStoreIds[0] || (__storeList[0] && __storeList[0].id) || '';
}
// 门店选择器（超管可见多门店时渲染；店长只看本店 → 不渲染，服务端也会强制落本店）
function storeSelectHtml(id, selectedId) {
  const list = __storeList || [];
  if (list.length <= 1) return '';
  const cur = selectedId || defaultFormStoreId();
  const opts = list.map(s =>
    `<option value="${escapeAttr(s.id)}"${s.id === cur ? ' selected' : ''}>${escapeHtml(s.name || s.id)}${s.isMain ? '（主店）' : ''}</option>`
  ).join('');
  return `<div class="form-group">
      <label class="form-label">门店</label>
      <select class="input" id="${id}">${opts}</select>
    </div>`;
}
// 读取门店选择器的值（未渲染 → 空串，由服务端按当前作用域解析）
function storeSelectValue(id) {
  const el = document.getElementById(id);
  return el ? el.value : '';
}
// 根据身份落定门店作用域（登录 / verify 后调用）
function syncStoreScopeFromIdentity(info) {
  if (!info) return;
  if (Array.isArray(info.storeIds)) myStoreIds = info.storeIds.slice();
  if (isStoreAdminMe()) {
    if (myStoreIds.length && myStoreIds.indexOf(currentStoreId) < 0) currentStoreId = myStoreIds[0];
  } else {
    let saved = '';
    try { saved = localStorage.getItem(CURRENT_STORE_KEY) || ''; } catch (e) {}
    currentStoreId = saved;
  }
}
async function loadStoreList() {
  try {
    const data = await adminApi('/api/admin/stores');
    __storeList = (data && data.stores) || [];
    if (data && data.scope && Array.isArray(data.scope.storeIds)) myStoreIds = data.scope.storeIds.slice();
  } catch (e) { __storeList = []; }
  if (isStoreAdminMe() && __storeList.length && !__storeList.some(s => s.id === currentStoreId)) {
    currentStoreId = __storeList[0].id;
  }
  renderStoreSwitcher();
  return __storeList;
}
function renderStoreSwitcher() {
  const wrap = document.getElementById('storeSwitch');
  const sel = document.getElementById('storeSelect');
  if (!wrap || !sel) return;
  if (!__storeList.length || (__storeList.length <= 1 && !isStoreAdminMe())) { wrap.style.display = 'none'; return; }
  wrap.style.display = '';
  let html = '';
  if (isSuperAdminMe()) html += '<option value="">全部门店</option>';
  __storeList.forEach(s => { html += `<option value="${escapeHtml(s.id)}">${escapeHtml(s.name)}${s.status === 'disabled' ? '（已停用）' : ''}</option>`; });
  sel.innerHTML = html;
  sel.value = currentStoreId || '';
  sel.disabled = isStoreAdminMe(); // 店长固定本店，不可切换
}
// 切换当前门店：持久化并重载当前页（列表 / 报表按门店刷新）
function onStoreChange(v) {
  currentStoreId = v || '';
  try { localStorage.setItem(CURRENT_STORE_KEY, currentStoreId); } catch (e) {}
  navigateTo(currentPage);
}
// 门店下拉（表单用）：多门店或店长时展示；单店部署返回空串（无感）
function storeSelectHtml(selectId, opts) {
  opts = opts || {};
  if (!__storeList.length || (__storeList.length <= 1 && !isStoreAdminMe())) return '';
  const cur = opts.value || defaultFormStoreId();
  const options = __storeList
    .map(s => `<option value="${escapeHtml(s.id)}" ${s.id === cur ? 'selected' : ''}>${escapeHtml(s.name)}</option>`)
    .join('');
  const tip = opts.tip || '门店余额 / 门票按门店独立核算，互不通用；月票 / 冠军卡 / 邀请函为全平台通用';
  return `<div class="form-row"><div class="form-group" style="flex:1;">
      <label class="form-label">${escapeHtml(opts.label || '归属门店')}</label>
      <select id="${selectId}">${options}</select>
      <div style="font-size:11px;color:var(--color-text-dim);margin-top:4px;">${escapeHtml(tip)}</div>
    </div></div>`;
}
function readStoreSelect(selectId) {
  const el = document.getElementById(selectId);
  return (el && el.value) || defaultFormStoreId();
}
// ────────────────────────────────────────────────────────────

// 当前登录管理员身份（登录后台后即解析并缓存；操作日志据此记录操作人，避免出现「未登录」）
let currentAdminUsername = null;
let currentAdminRole = null;
let currentIsSuperAdmin = false;
const ADMIN_USERNAME_KEY = 'poker_admin_username';

function getCachedAdminUsername() {
  try { return localStorage.getItem(ADMIN_USERNAME_KEY) || ''; } catch (e) { return ''; }
}
// 落定当前管理员身份（登录 / 已登录校验 / 主动查询 三处统一调用）
function applyAdminIdentity(info) {
  if (!info || !info.username) return;
  currentAdminUsername = info.username;
  if (info.role) currentAdminRole = info.role;
  if (info.isSuperAdmin !== undefined) currentIsSuperAdmin = !!info.isSuperAdmin;
  try { localStorage.setItem(ADMIN_USERNAME_KEY, info.username); } catch (e) { /* 存储不可用时忽略 */ }
  syncStoreScopeFromIdentity(info); // 落定门店作用域（店长固定本店 / 超管恢复上次选择）
  if (typeof Store.setOperator === 'function') Store.setOperator(info.username);
}
// 主动解析并写入身份（登录成功、页面初始化时调用；幂等）
async function refreshMyAdminIdentity() {
  try {
    const name = await getCurrentAdminUsername();
    if (name) currentAdminUsername = name;
    return currentAdminUsername;
  } catch (e) { return currentAdminUsername; }
}

// 本地操作日志（浏览器本地会员数据的操作；线上数据操作由服务器 operation_logs 记录）
// 与服务器日志在「操作日志」页合并展示，操作人一律取「当前登录管理员」。
const LOCAL_OPLOG_KEY = 'poker_local_oplogs';
function logLocalOp(action, context, targetName) {
  try {
    // 身份兜底：优先内存中的当前管理员，其次本机缓存的登录名；仍未解析到则异步补一次（下次即有值）
    const who = currentAdminUsername || getCachedAdminUsername() || '';
    if (!who) refreshMyAdminIdentity();
    const list = JSON.parse(localStorage.getItem(LOCAL_OPLOG_KEY) || '[]');
    list.unshift({
      action, context, targetName: targetName || '',
      ts: Date.now(),
      adminUsername: who || '未登录',
      isSuperAdmin: isSuperAdminMe(),
      local: true,
      ip: null,                         // 本地浏览器操作，无网络请求 IP
      ua: navigator.userAgent || '',    // 浏览器 UA
      channel: '本机浏览器',             // 访问方式
    });
    // 日志不做条数截断；仅在超出浏览器存储配额时缩减本次写入量（保护性兜底）
    let cap = list.length;
    for (;;) {
      try { localStorage.setItem(LOCAL_OPLOG_KEY, JSON.stringify(list.slice(0, cap))); break; }
      catch (e) { if (cap <= 200) break; cap = Math.floor(cap / 2); }
    }
    // 本地会员/流水数据发生变化 → 标记待推送 + 防抖推送服务器镜像（流水报表/备份以服务端汇总为准）
    markLocalFlowDirty();
    scheduleLocalFlowSync();
  } catch (e) { /* ignore */ }
}

// 本地会员数据 → 服务器镜像（member_flows.json）：本地操作后防抖推送；
// 打开「全局流水」或生成报表前会再强制同步一次。
let __localSyncTimer = null;
// 「本机有未推送改动」标记（内存+localStorage 双份）：广播拉取不直接覆盖（防旧镜像复活已删会员）；刷新后靠标记启动补推
const LOCAL_FLOW_DIRTY_KEY = 'poker_local_flow_dirty';
const LOCAL_FLOW_SYNCED_KEY = 'poker_local_flow_synced';
let __localFlowPending = false;
function isLocalFlowDirty() {
  if (__localFlowPending) return true;
  try { return localStorage.getItem(LOCAL_FLOW_DIRTY_KEY) === '1'; } catch (e) { return false; }
}
function markLocalFlowDirty() {
  __localFlowPending = true;
  try { localStorage.setItem(LOCAL_FLOW_DIRTY_KEY, '1'); } catch (e) { /* 忽略配额异常 */ }
}
function clearLocalFlowDirty() {
  __localFlowPending = false;
  try { localStorage.removeItem(LOCAL_FLOW_DIRTY_KEY); } catch (e) { /* 忽略 */ }
}
function scheduleLocalFlowSync() {
  if (__localSyncTimer) clearTimeout(__localSyncTimer);
  __localSyncTimer = setTimeout(() => { __localSyncTimer = null; syncLocalFlowToServer().catch(() => {}); }, 800);
}
// 本地会员一经变动（新增/删除/编辑/充值/发票…）就标记待推送并推送镜像；
// 不能只依赖操作日志链路（日志写失败或未登录时会漏推）
window.addEventListener('poker:local-members-changed', () => { markLocalFlowDirty(); scheduleLocalFlowSync(); });
// 启动时若有未推送的本地改动（例如删完会员就刷新了页面）立即补推，避免被服务器旧镜像覆盖
window.addEventListener('DOMContentLoaded', () => { if (isLocalFlowDirty()) scheduleLocalFlowSync(); });

// 推/拉判定（纯函数，tests/verify-local-member-delete.js 覆盖）：仅「从未推送成功 + 无本机改动 + 为空」才拉取，其余一律推（含删空的正常状态）
function shouldPushLocalFlow(memberCount, txCount, everSynced, dirty) {
  if (memberCount > 0 || txCount > 0) return true;
  return !!(everSynced || dirty);
}
// 本浏览器稳定标识：用于「本地会员镜像同步」广播时排除发起端，避免自身回环重渲染
const ADMIN_CLIENT_ID = (() => {
  try {
    let v = localStorage.getItem('poker_admin_client_id');
    if (!v) { v = 'ac_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36); localStorage.setItem('poker_admin_client_id', v); }
    return v;
  } catch (e) { return 'ac_' + Math.random().toString(36).slice(2, 10); }
})();
// 最近一次本端推送本地镜像的时间戳：收到广播时用于判断是否为自己刚推送
let __lastLocalFlowPushAt = 0;
async function syncLocalFlowToServer() {
  try {
    const members = Store.getMembers() || [];
    const txs = Store.getTransactions() || [];
    // 保护：本机从未推送成功、也没有本机改动、且数据为空（新设备 / 刚清浏览器缓存）→ 拉取，绝不用空数据覆盖服务器。
    // 反之「管理员在本机把会员删光了」是正常状态，必须推空；仅凭「是否为空」判断会把删空误判成新设备，不推反拉。
    const everSynced = (() => { try { return localStorage.getItem(LOCAL_FLOW_SYNCED_KEY) === '1'; } catch (e) { return false; } })();
    if (!shouldPushLocalFlow(members.length, txs.length, everSynced, isLocalFlowDirty())) {
      await pullLocalFlowFromServer();
      return;
    }
    __lastLocalFlowPushAt = Date.now();
    await adminApi('/api/admin/local-flow-sync', {
      method: 'POST',
      body: JSON.stringify({ members, transactions: txs, clientId: ADMIN_CLIENT_ID }),
    });
    clearLocalFlowDirty();
    try { localStorage.setItem(LOCAL_FLOW_SYNCED_KEY, '1'); } catch (e) { /* 忽略配额异常 */ }
  } catch (e) {
    // 服务器不在线：本地数据不受影响，但要标记「有未推送改动」，
    // 避免随后任何一次拉取合并把本机刚删除的会员用服务器旧镜像复活。
    markLocalFlowDirty();
  }
}
// 拉取本地会员镜像合并：以服务器为准（全局最新快照），保留本机独有会员防误删
async function pullLocalFlowFromServer() {
  // 本机有尚未推送成功的改动（例如断网时删了会员、或删完就刷新了页面）→ 先把本机状态推上去，绝不先合并
  if (isLocalFlowDirty()) { await syncLocalFlowToServer(); return; }
  try {
    const d = await adminApi('/api/admin/local-flow');
    const remote = Array.isArray(d.members) ? d.members : [];
    if (!remote.length || typeof Store.applyRemoteMembers !== 'function') return;
    const remoteById = new Map(remote.filter(m => m && m.id).map(m => [m.id, m]));
    const local = Store.getMembers() || [];
    const merged = local.map(m => remoteById.has(m.id) ? remoteById.get(m.id) : m);
    const localIds = new Set(local.map(m => m.id));
    remote.forEach(m => { if (m && m.id && !localIds.has(m.id)) merged.push(m); });
    Store.applyRemoteMembers(merged);
  } catch (e) { /* 离线忽略 */ }
}

// 会员管理 =======
// 门店（分店）管理 =======
function renderStores(headerActions, mainBody) {
  headerActions.innerHTML = isSuperAdminMe()
    ? `<button class="btn btn-primary" onclick="showStoreFormModal()">+ 新增门店</button>
       <button class="btn" onclick="loadStoresPage()">刷新</button>`
    : `<button class="btn" onclick="loadStoresPage()">刷新</button>`;
  mainBody.innerHTML = `<div class="control-panel" style="padding:14px;color:var(--color-text-dim);font-size:13px;">加载中…</div>`;
  loadStoresPage();
}
async function loadStoresPage() {
  const body = document.getElementById('mainBody');
  if (!body) return;
  let data;
  try { data = await adminApi('/api/admin/stores'); }
  catch (e) { body.innerHTML = `<div class="empty-state"><div class="title">加载失败</div><div>${escapeHtml(e.message || '')}</div></div>`; return; }
  const list = (data && data.stores) || [];
  __storeList = list.slice();
  renderStoreSwitcher();
  const canManage = !!(data && data.canManage);
  let html = `<div class="control-panel" style="margin-bottom:16px;">
    <div class="cp-header">
      <div style="font-size:16px;font-weight:600;">门店（分店）· 分店财务独立</div>
      <div style="font-size:12px;color:var(--color-text-dim);">门店余额 / 门店门票按门店隔离；月票 / 冠军卡 / 邀请函为全平台通用</div>
    </div>
    <div class="table-scroll">
      <table class="data-table">
        <thead><tr>
          <th>门店</th><th>财务账户</th><th class="ta-right">会员数</th>
          <th class="ta-right">门店余额合计</th><th class="ta-right">门店门票合计</th>
          <th class="ta-right">已付订单</th><th class="ta-right">订单营收</th><th class="ta-right">赛事数</th>
          <th>状态</th><th>操作</th>
        </tr></thead><tbody>`;
  if (!list.length) {
    html += `<tr><td colspan="10" style="text-align:center;color:var(--color-text-dim);padding:20px;">暂无门店</td></tr>`;
  } else {
    list.forEach(s => {
      html += `<tr>
        <td><b>${escapeHtml(storeDisplayName(s.name))}</b>${s.isMain ? ' <span style="font-size:11px;color:var(--color-gold);">主店</span>' : ''}<div style="font-size:11px;color:var(--color-text-dim);">${escapeHtml(s.id)}</div></td>
        <td style="font-size:12px;color:var(--color-text-dim);">${escapeHtml(s.financeAccountId || '')}</td>
        <td class="ta-right">${s.memberCount || 0}</td>
        <td class="ta-right">¥${Number(s.totalBalance || 0).toLocaleString()}</td>
        <td class="ta-right">${s.totalTickets || 0}</td>
        <td class="ta-right">${s.paidOrders || 0}</td>
        <td class="ta-right">¥${Number(s.orderRevenue || 0).toLocaleString()}</td>
        <td class="ta-right">${s.tournamentCount || 0}</td>
        <td>${s.status === 'disabled' ? '<span style="color:var(--color-red);">已停用</span>' : '<span style="color:var(--color-green);">启用中</span>'}</td>
        <td>${canManage ? `<button class="btn btn-sm" onclick="showStoreFormModal('${escapeHtml(s.id)}')">编辑</button>` : '<span style="font-size:12px;color:var(--color-text-dim);">只读</span>'}</td>
      </tr>`;
    });
  }
  html += `</tbody></table></div></div>`;
  // 分店财务报表（数据源＝资产变动台账；门店资产按 storeId、通用票核销按消费发生门店归集）
  html += `<div class="control-panel" style="margin-top:16px;">
    <div class="cp-header">
      <div>
        <div style="font-size:16px;font-weight:600;">分店财务报表</div>
        <div style="font-size:12px;color:var(--color-text-dim);">数据源＝资产变动台账（快照仅用于页面展示）· 周期：<b id="sfRangeLabel">本月</b> · <span id="sfLiveBadge">&#128260; 实时同步中</span></div>
      </div>
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
        <select class="input" id="sfRangeSel" style="width:auto;" onchange="loadStoreFinancePanel(this.value)">
          <option value="month">本月</option>
          <option value="all">全部时间</option>
        </select>
        <button class="btn btn-sm" onclick="loadStoreFinancePanel()">&#8635; 刷新</button>
        <button class="btn btn-sm btn-primary" onclick="exportStoreFinanceCsv()">&#128229; 导出 CSV</button>
      </div>
    </div>
    <div id="storeFinanceBody" style="font-size:13px;color:var(--color-text-dim);">加载中…</div>
  </div>`;
  // 门店财务报表邮件（店长可自行设置本店收件人；邮件内容仅含本店数据）
  html += `<div class="control-panel" style="margin-top:12px;">
    <div class="cp-header">
      <div>
        <div style="font-size:16px;font-weight:600;">报表邮件推送（本门店）</div>
        <div style="font-size:12px;color:var(--color-text-dim);">按门店独立配置；推送内容只包含该门店的财务报表，不含其他门店数据</div>
      </div>
    </div>
    <div id="storeMailBody" style="font-size:13px;color:var(--color-text-dim);">加载中…</div>
  </div>`;
  html += `<div style="font-size:12px;color:var(--color-text-dim);line-height:1.9;">
    · 在「会员管理」顶部的门店切换器中选择门店，即可为该门店充值 / 发门票（门店隔离资产）；<br>
    · 创建赛事时指定「举办门店」，赛事奖励圈门票将自动发放到该举办门店；<br>
    · 给管理员分配「门店管理员」角色并绑定门店后，店长仅能看到本店财务与本店隔离资产。
  </div>`;
  body.innerHTML = html;
  loadStoreFinancePanel();
  loadStoreReportMailPanel();
  startStoreFinanceAutoRefresh();
}

// ── 分店财务报表（以资产台账为准；口径见产品文档 §12.11）──
let __storeFinanceRange = 'month'; // month | all
function storeFinanceRangeOf(mode) {
  if (mode === 'all') return { from: '', to: '', label: '全部时间' };
  const now = new Date();
  const p = n => String(n).padStart(2, '0');
  const iso = d => `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  return { from: iso(new Date(now.getFullYear(), now.getMonth(), 1)), to: iso(new Date(now.getTime() + 86400000)), label: '本月' };
}
async function loadStoreFinancePanel(mode, silent) {
  if (mode && (mode === 'month' || mode === 'all')) __storeFinanceRange = mode;
  const box = document.getElementById('storeFinanceBody');
  if (!box) return;
  const sel = document.getElementById('sfRangeSel');
  if (sel) sel.value = __storeFinanceRange;
  const lbl = document.getElementById('sfRangeLabel');
  const r = storeFinanceRangeOf(__storeFinanceRange);
  if (lbl) lbl.textContent = r.label;
  if (!silent) box.innerHTML = '<div style="padding:8px 0;">加载中…</div>';
  let res;
  try {
    const q = new URLSearchParams();
    if (r.from) q.set('startTime', r.from);
    if (r.to) q.set('to', r.to);
    res = await adminApi('/api/admin/report/storeFinanceReport?' + q.toString());
  } catch (e) {
    box.innerHTML = `<div style="color:var(--color-red);padding:8px 0;">加载失败：${escapeHtml(e.message || '')}</div>`;
    return;
  }
  markStoreFinanceRefreshed();
  // 店长：data 为单店对象；超管：data.stores 为数组
  const d = (res && res.data) || {};
  const list = Array.isArray(d.stores) ? d.stores : (d && d.storeId ? [d] : []);
  if (!list.length) { box.innerHTML = '<div style="padding:8px 0;">暂无数据</div>'; return; }
  const money = v => '¥' + Number(v || 0).toLocaleString();
  const num = v => String(Number(v || 0));
  let h = `<div class="table-scroll"><table class="data-table"><thead><tr>
    <th>门店</th>
    <th class="ta-right">余额充值</th><th class="ta-right">门票售卖</th><th class="ta-right">后台/活动发放</th><th class="ta-right">赛事奖励门票</th>
    <th class="ta-right">余额核销</th><th class="ta-right">门票核销</th>
    <th class="ta-right">月票核销</th><th class="ta-right">邀请函核销</th>
    <th class="ta-right">退款金额</th><th class="ta-right">退款门票</th>
  </tr></thead><tbody>`;
  list.forEach(s => {
    h += `<tr>
      <td><b>${escapeHtml(s.storeName || s.storeId || '')}</b></td>
      <td class="ta-right">${money(s.rechargeTotal)}</td>
      <td class="ta-right">${num(s.sellStoreTicketTotal)}</td>
      <td class="ta-right">${num(s.grantStoreTicketTotal)}</td>
      <td class="ta-right">${num(s.eventRewardTicketTotal)}</td>
      <td class="ta-right">${money(s.consumeStoreBalanceTotal)}</td>
      <td class="ta-right">${num(s.consumeStoreTicketTotal)}</td>
      <td class="ta-right">${num(s.consumeMonthTicketTotal)}</td>
      <td class="ta-right">${num(s.consumeInvitationTotal)}</td>
      <td class="ta-right">${money(s.refundAmount)}</td>
      <td class="ta-right">${num(s.refundTicket)}</td>
    </tr>`;
  });
  h += '</tbody></table></div>';
  if (list.length > 1) {
    const sum = k => list.reduce((a, s) => a + (Number(s[k]) || 0), 0);
    h += `<div style="margin-top:8px;font-size:12px;color:var(--color-text-dim);line-height:1.8;">
      全平台合计：余额充值 <b>${money(sum('rechargeTotal'))}</b> · 门票售卖 <b>${num(sum('sellStoreTicketTotal'))}</b> 张 ·
      赛事奖励 <b>${num(sum('eventRewardTicketTotal'))}</b> 张 · 余额核销 <b>${money(sum('consumeStoreBalanceTotal'))}</b> ·
      通用票核销（月/邀请函）<b>${num(sum('consumeMonthTicketTotal'))}/${num(sum('consumeInvitationTotal'))}</b>
    </div>`;
  }
  h += `<div style="margin-top:8px;font-size:12px;color:var(--color-text-dim);">「月票/邀请函核销」为本店核销掉的通用票（仅统计，不计入本店营收）。</div>`;
  box.innerHTML = h;
}
async function exportStoreFinanceCsv() {
  const r = storeFinanceRangeOf(__storeFinanceRange);
  try {
    const task = await adminApi('/api/admin/report/exportStoreFinance', {
      method: 'POST',
      body: JSON.stringify({ startTime: r.from, endTime: r.to }),
    });
    const taskId = task && task.data && task.data.taskId;
    if (!taskId) throw new Error('导出任务创建失败');
    const st = await adminApi('/api/admin/report/exportTask?taskId=' + encodeURIComponent(taskId));
    const url = st && st.data && st.data.downloadUrl;
    if (!url) throw new Error('导出文件未就绪');
    const headers = {};
    const tk = localStorage.getItem('poker_admin_token');
    if (tk) headers['x-admin-token'] = tk;
    const k = (typeof window !== 'undefined') && window.__POKER_API_KEY__;
    if (k) headers['X-API-Key'] = k;
    const res = await fetch(adminApiBase() + url, { headers });
    if (!res.ok) throw new Error('下载失败（' + res.status + '）');
    const blob = await res.blob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = st.data.fileName || '分店财务报表.csv';
    a.click();
    URL.revokeObjectURL(a.href);
    showToast('分店财务报表已导出', 'success');
  } catch (e) {
    showToast(e.message || '导出失败', 'error');
  }
}

// ── 分店财务报表：实时刷新（15s 轮询；离开本页自动停止，后台标签页不刷）──
const SF_AUTO_MS = 15000;
let __sfTimer = null;
function startStoreFinanceAutoRefresh() {
  stopStoreFinanceAutoRefresh();
  __sfTimer = setInterval(() => {
    if (currentPage !== 'stores') { stopStoreFinanceAutoRefresh(); return; }
    if (document.hidden) return;
    loadStoreFinancePanel(null, true); // 静默刷新：不清屏、不打断输入
  }, SF_AUTO_MS);
}
function stopStoreFinanceAutoRefresh() {
  if (__sfTimer) { clearInterval(__sfTimer); __sfTimer = null; }
}
function markStoreFinanceRefreshed() {
  const el = document.getElementById('sfLiveBadge');
  if (!el) return;
  const t = new Date();
  const p = n => String(n).padStart(2, '0');
  el.textContent = '🔄 实时 · 最近更新 ' + p(t.getHours()) + ':' + p(t.getMinutes()) + ':' + p(t.getSeconds());
}

// ── 门店财务报表邮件（店长可自行配置本店；邮件只含本店数据）──
function storeMailTargetStoreId() {
  // 超管跟随侧边栏门店切换器（未选=总店）；店长由服务端强制其绑定门店
  const cur = typeof getCurrentStoreId === 'function' ? getCurrentStoreId() : '';
  return cur || '';
}
async function loadStoreReportMailPanel() {
  const box = document.getElementById('storeMailBody');
  if (!box) return;
  const sid = storeMailTargetStoreId();
  box.innerHTML = '<div style="padding:8px 0;">加载中…</div>';
  let res;
  try {
    res = await adminApi('/api/admin/store/reportMail' + (sid ? '?storeId=' + encodeURIComponent(sid) : ''));
  } catch (e) {
    box.innerHTML = `<div style="color:var(--color-red);padding:8px 0;">加载失败：${escapeHtml(e.message || '')}</div>`;
    return;
  }
  const d = (res && res.data) || {};
  const m = d.mail || {};
  const freqTxt = v => (v === 'weekly' ? '每周' : (v === 'monthly' ? '每月' : '每日'));
  const canEdit = !!d.canEdit;
  box.innerHTML = `
    <div style="display:flex;align-items:center;gap:14px;flex-wrap:wrap;margin-bottom:10px;">
      <div style="font-size:13px;">门店：<b>${escapeHtml(d.storeName || '-')}</b></div>
      <label style="display:flex;align-items:center;gap:6px;font-size:13px;cursor:pointer;${canEdit ? '' : 'opacity:.6;'}">
        <input type="checkbox" id="sm_enabled" ${m.enabled ? 'checked' : ''} ${canEdit ? '' : 'disabled'}> 开启定时推送
      </label>
      <span style="font-size:12px;color:${d.emailReady ? 'var(--color-green)' : 'var(--color-orange)'};">
        ${d.emailReady ? '● 邮件服务已就绪' : '○ 邮件服务未就绪（请超管在「系统设置 → 邮件服务」启用）'}
      </span>
      ${m.lastRunAt ? `<span style="font-size:12px;color:var(--color-text-dim);">上次发送：${escapeHtml(fmtDateTime(m.lastRunAt))}</span>` : ''}
    </div>
    <div class="form-row" style="display:flex;gap:10px;flex-wrap:wrap;align-items:flex-end;">
      <div class="form-group" style="flex:2;min-width:260px;">
        <label class="form-label">收件邮箱（多个用逗号分隔，最多 10 个）</label>
        <input class="input" id="sm_emailTo" placeholder="例如 boss@example.com, finance@example.com" value="${escapeHtml(m.emailTo || '')}" ${canEdit ? '' : 'disabled'}>
      </div>
      <div class="form-group" style="min-width:120px;">
        <label class="form-label">频率</label>
        <select class="input" id="sm_freq" ${canEdit ? '' : 'disabled'}>
          <option value="daily"${m.freq === 'daily' ? ' selected' : ''}>每日</option>
          <option value="weekly"${m.freq === 'weekly' ? ' selected' : ''}>每周</option>
          <option value="monthly"${m.freq === 'monthly' ? ' selected' : ''}>每月</option>
        </select>
      </div>
      <div class="form-group" style="min-width:90px;">
        <label class="form-label">时间</label>
        <div style="display:flex;gap:4px;align-items:center;">
          <input class="input" id="sm_hour" type="number" min="0" max="23" style="width:70px;" value="${Number(m.hour) || 0}" ${canEdit ? '' : 'disabled'}>
          <span>:</span>
          <input class="input" id="sm_minute" type="number" min="0" max="59" style="width:70px;" value="${Number(m.minute) || 0}" ${canEdit ? '' : 'disabled'}>
        </div>
      </div>
      <div class="form-group">
        ${canEdit ? `<button class="btn btn-primary" onclick="saveStoreReportMail()">保存</button>` : ''}
        ${canEdit ? `<button class="btn" onclick="sendStoreReportMailNow()">立即发送一次</button>` : ''}
      </div>
    </div>
    <div style="font-size:12px;color:var(--color-text-dim);line-height:1.8;">
      · 邮件内容为「${escapeHtml(d.storeName || '本门店')}」的财务报表（当前口径：本月至今的台账统计），<b>不含其他门店数据</b>；<br>
      · 首次开启后会立即补发一次（便于确认配置可用），之后按所选频率发送（每周默认周一、每月默认 1 号）；<br>
      · 每次修改收件人与开关都会记录到操作日志，超管可在「操作日志」中查看。
    </div>`;
}
async function saveStoreReportMail() {
  const sid = storeMailTargetStoreId();
  const val = id => { const el = document.getElementById(id); return el ? el.value : ''; };
  const chk = document.getElementById('sm_enabled');
  const body = {
    enabled: !!(chk && chk.checked),
    emailTo: val('sm_emailTo'),
    freq: val('sm_freq') || 'daily',
    hour: parseInt(val('sm_hour'), 10) || 0,
    minute: parseInt(val('sm_minute'), 10) || 0,
  };
  if (sid) body.storeId = sid;
  try {
    await adminApi('/api/admin/store/reportMail', { method: 'POST', body: JSON.stringify(body) });
    showToast('报表邮件设置已保存', 'success');
    loadStoreReportMailPanel();
  } catch (e) {
    showToast(e.message || '保存失败', 'error');
  }
}
async function sendStoreReportMailNow() {
  const sid = storeMailTargetStoreId();
  if (!confirm('立即向已配置的收件邮箱发送一次本门店财务报表？')) return;
  try {
    const res = await adminApi('/api/admin/store/reportMail/send-now', { method: 'POST', body: JSON.stringify(sid ? { storeId: sid } : {}) });
    const to = (res && res.data && res.data.to) || [];
    showToast('已发送 → ' + (to.join('、') || '收件人'), 'success');
    loadStoreReportMailPanel();
  } catch (e) {
    showToast(e.message || '发送失败', 'error');
  }
}
function showStoreFormModal(storeId) {
  const s = storeId ? (__storeList.find(x => x.id === storeId) || {}) : {};
  const isEdit = !!storeId;
  showModal({
    title: isEdit ? '编辑门店' : '新增门店',
    body: `
      <div style="display:flex;flex-direction:column;gap:12px;">
        <label style="font-size:13px;color:var(--color-text-dim);">门店名称
          <input class="input" id="storeFormName" value="${escapeHtml(s.name || '')}" placeholder="如：城东旗舰店" style="margin-top:6px;">
        </label>
        ${isEdit ? `<label style="font-size:13px;color:var(--color-text-dim);">门店 ID
          <div class="input" style="margin-top:6px;background:var(--color-bg-2);color:var(--color-text-dim);">${escapeHtml(storeId)}</div>
        </label>` : ''}
        ${isEdit && !s.isMain ? `<label style="font-size:13px;color:var(--color-text-dim);">状态
          <select class="input" id="storeFormStatus" style="margin-top:6px;">
            <option value="active" ${s.status !== 'disabled' ? 'selected' : ''}>启用</option>
            <option value="disabled" ${s.status === 'disabled' ? 'selected' : ''}>停用</option>
          </select>
        </label>` : ''}
        <div style="font-size:12px;color:var(--color-text-dim);">门店余额 / 门票按门店独立核算，互不通用。</div>
      </div>`,
    footer: `<button class="btn" onclick="closeModal()">取消</button>
             <button class="btn btn-primary" onclick="submitStoreForm(${isEdit ? `'${escapeHtml(storeId)}'` : 'null'})">保存</button>`,
  });
}
async function submitStoreForm(storeId) {
  const nameEl = document.getElementById('storeFormName');
  const name = (nameEl && nameEl.value || '').trim();
  if (!name) return showToast('请填写门店名称', 'warning');
  const statusEl = document.getElementById('storeFormStatus');
  const payload = { name };
  if (storeId) payload.id = storeId;
  if (statusEl) payload.status = statusEl.value;
  try {
    await adminApi('/api/admin/stores', { method: 'POST', body: JSON.stringify(payload) });
    closeModal();
    showToast(storeId ? '门店已更新' : '门店已新增', 'success');
    await loadStoreList();
    loadStoresPage();
  } catch (e) { showToast(e.message || '保存失败', 'error'); }
}

function renderMemberManagement(headerActions, mainBody) {
  headerActions.innerHTML = `
    <button class="btn btn-gold" onclick="showQRRegisterModal()">扫码注册/登录</button>
    <button class="btn btn-primary" onclick="showAddMemberModal()">添加会员</button>
    <button class="btn" onclick="showRechargeModal()">充值</button>
    <button class="btn btn-warning" onclick="showBatchDeductBalanceModal()">扣余额</button>
    <button class="btn" onclick="showIssueTicketModal()">发门票</button>
    <button class="btn" onclick="showIssueTicketModal(null, 'monthly')">发月票</button>
    <button class="btn btn-warning" onclick="showBatchDeductTicketModal('ticket')">扣门票</button>
    <button class="btn btn-warning" onclick="showBatchDeductTicketModal('monthly')">扣月票</button>
    <button class="btn" onclick="showIssueChampionCardModal()">发冠军卡</button>
    <button class="btn btn-warning" onclick="showBatchDeductTicketModal('champion')">扣冠军卡</button>
    <button class="btn btn-gold" onclick="showInvitationIssueModal()">发邀请函</button>
    ${isSuperAdminMe() ? `<button class="btn" onclick="showTransactionsReportModal()">流水报表</button>` : ''}
  `;

  const members = Store.getMembers();
  const transactions = Store.getTransactions(30);

  let html = '';

  // 服务器连接提示条
  if (!isServerConnected()) {
    html += `
      <div style="background: rgba(255,152,0,0.12); border: 1px solid rgba(255,152,0,0.3); color: var(--color-orange); border-radius: 10px; padding: 10px 14px; font-size: 13px; margin-bottom: 14px;">
        &#9888;&#65039; 未连接本机服务。本地会员数据不受影响；选手扫码注册 / 自助报名 / 线上用户管理需要服务在线，请在「系统设置」中确认地址并开启自动连接。
      </div>`;
  }

  // 搜索筛选（编号 / 手机号 / 昵称，任一命中即显示）
  html += `
    <div class="control-panel" style="padding: 12px 20px; margin-bottom: 16px;">
      <div style="display: flex; gap: 10px; align-items: center; flex-wrap: wrap;">
        <span style="font-size: 14px; color: var(--color-text-dim);">&#128269; 筛选会员</span>
        <input class="input" id="memberSearchInput" style="flex: 1; min-width: 240px;" placeholder="输入 编号 / 账号名 / 手机号 / 邮箱 / 昵称，任一匹配即显示（含线上注册用户）" oninput="filterMemberRows(this.value)">
        <button class="btn btn-sm" onclick="document.getElementById('memberSearchInput').value='';filterMemberRows('')">清除</button>
      </div>
    </div>`;

  // 注册用户区块（选手自助注册的线上账号） =====
  html += `
    <div class="control-panel" style="margin-bottom: 16px;">
      <div class="cp-header">
        <div style="font-size: 16px; font-weight: 600;">注册用户 <span id="srvUsersCount" style="color: var(--color-text-dim); font-weight: 400;"></span></div>
        <div style="font-size: 12px; color: var(--color-text-dim);">选手通过手机扫码注册后自动出现在这里，可充值 / 发门票，报名时自动入座</div>
      </div>
      <div id="srvUsersStats" style="display:flex;flex-wrap:wrap;gap:10px;padding:10px 14px 0;color:var(--color-text-dim);font-size:13px;"></div>
      <div id="srvUsersBody" style="padding: 14px; color: var(--color-text-dim); font-size: 13px;">加载中…</div>
    </div>`;

  // 本地会员区块 =====
  if (members.length === 0) {
    html += `
      <div class="empty-state">
        <div class="icon">&#127873;</div>
        <div class="title">暂无本地会员</div>
        <div style="margin-bottom: 16px;">本地会员由管理员手动维护；线上注册用户则由选手扫码自助注册</div>
        <button class="btn btn-primary" onclick="showAddMemberModal()">+ 添加会员</button>
      </div>`;
  } else {
    html += `
      <div class="control-panel" style="margin-bottom: 16px;">
        <div class="cp-header">
          <div style="font-size: 16px; font-weight: 600;">本地会员 (${members.length} 人)</div>
          <div style="font-size: 12px; color: var(--color-text-dim);">本机维护的会员数据；线上注册用户单独在上方区块</div>
        </div>
        <div class="table-scroll">
          <table class="data-table member-table">
            <thead><tr>
              <th>会员</th>
              <th class="ta-right">余额</th>
              <th class="ta-right">门票</th>
              <th class="ta-right">月票</th>
              <th class="ta-right">冠军卡</th>
              <th class="ta-right">邀请函</th>
              <th>段位/积分</th>
              <th class="ta-right">操作</th>
            </tr></thead>
            <tbody id="localMemberGrid">
    `;
    for (const m of members) {
      const tier = (typeof Store.computeLocalTier === 'function') ? Store.computeLocalTier(m.points || 0) : null;
      const memberNoFmt = m.memberNo ? String(m.memberNo).padStart(7, '0') : '-';
      const invs = m.invitations || [];
      const invUnused = invs.filter(x => !x.used).length;
      const lmTopName = `<strong>${escapeHtml(m.nickname || m.name)}</strong>${m.disabled ? ' <span class="badge badge-finished">已禁用</span>' : ''}`;
      const lmSub = `<span class="mn-id"><code>#${memberNoFmt}</code></span>${m.username ? '<span class="mn-account"><code>@' + escapeHtml(m.username) + '</code></span>' : ''}`;
      const lmTier = tier
        ? `<span class="badge" style="color:${tier.tierColor};border:1px solid ${tier.tierColor};">${tier.tierIcon} ${tier.tierName}</span>
           <div style="font-size:11px;color:var(--color-text-dim);margin-top:3px;white-space:nowrap;">总 ${m.points || 0} 分（本地会员无赛季）</div>`
        : `<div style="font-size:12px;white-space:nowrap;">总 ${m.points || 0} 分（本地会员无赛季）</div>`;
      html += memberRowHtml({
        avatarHtml: adminAvatarHtml(m.avatar, m.name, 34),
        topName: lmTopName,
        subLine: lmSub,
        balance: m.balance,
        tickets: m.tickets,
        monthly: m.monthlyTickets,
        champion: m.championCards,
        invites: `${invUnused}/${invs.length}`,
        tierHtml: lmTier,
        menuHtml: rowMenuHtml('lm_' + m.id, [
          { label: '充值', cls: 'btn-primary', onclick: `showRechargeModal('${m.id}')` },
          { label: '扣余额', cls: 'btn-warning', onclick: `showLocalDeductBalanceModal('${m.id}')` },
          { label: '发门票', onclick: `showIssueTicketModal('${m.id}')` },
          { label: '发月票', onclick: `showIssueTicketModal('${m.id}','monthly')` },
          { label: '扣门票', cls: 'btn-warning', onclick: `showLocalDeductTicketModal('${m.id}')` },
          { label: '扣月票', cls: 'btn-warning', onclick: `showLocalDeductTicketModal('${m.id}','monthly')` },
          { label: '发冠军卡', onclick: `showIssueChampionCardModal('${m.id}')` },
          { label: '扣冠军卡', cls: 'btn-warning', onclick: `showLocalDeductTicketModal('${m.id}','champion')` },
          { label: '发邀请函', cls: 'btn-gold', onclick: `showInvitationIssueModal('${m.id}')` },
          { label: '邀请函管理', onclick: `showInvitationManageModal('${m.id}')` },
          { label: '查看流水', onclick: `showMemberTransactions('${m.id}')` },
          { label: '查看战绩', onclick: `showLocalMemberStats('${m.id}')` },
          { label: '重置密码', onclick: `showLocalResetPwd('${m.id}')` },
          ...(isSuperAdminMe() ? [
            m.disabled
              ? { label: '启用会员', cls: 'btn-success', onclick: `toggleLocalMemberStatus('${m.id}')` }
              : { label: '禁用会员', cls: 'btn-warning', onclick: `toggleLocalMemberStatus('${m.id}')` },
            { label: '编辑', onclick: `showEditMemberModal('${m.id}')` },
            { label: '删除', cls: 'btn-danger', onclick: `confirmDeleteMember('${m.id}')` },
          ] : []),
        ], m.name),
      });
    }
    html += '</tbody></table></div></div>';
  }

  if (isSuperAdminMe()) {
    html += `
      <div class="control-panel" style="padding: 12px 20px;">
        <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;">
          <div style="font-size:14px;font-weight:600;">全局流水（充值 / 发门票 / 发月票 / 扣票 / 报名等）</div>
          <button class="btn btn-sm btn-primary" onclick="navigateTo('transactions')">&#128176; 查看全局流水报表</button>
        </div>
        <div style="font-size:12px;color:var(--color-text-dim);margin-top:6px;">完整流水明细已迁移至独立「全局流水」页；本页仅保留入口。</div>
      </div>`;
  }


  mainBody.innerHTML = html;
  loadServerUsersPanel();
}

// 会员搜索筛选：按行文本（含编号/手机号/昵称/账号名/邮箱）过滤，与「期间/状态」卡片筛选叠加生效
function filterMemberRows(keyword) {
  window.__memberKeyword = keyword || '';
  applyMemberFilters();
}

// 下拉选择框搜索（充值/发门票弹窗用）：输入时按选项文本过滤，并自动选中第一个可见项
// 用 hidden 属性而非 style.display（option 元素在部分浏览器下 display 过滤无效）
function enableSelectSearch(selectId, searchId) {
  const input = document.getElementById(searchId);
  const sel = document.getElementById(selectId);
  if (!input || !sel) return;
  input.addEventListener('input', () => {
    const kw = input.value.trim().toLowerCase();
    let firstVisible = null;
    [...sel.options].forEach(o => {
      const match = !kw || (o.textContent || '').toLowerCase().includes(kw);
      o.hidden = !match;
      if (match && !firstVisible) firstVisible = o;
    });
    // 当前选中项被隐藏时自动切换为第一个可见项，保证下拉始终有值
    const cur = sel.selectedOptions && sel.selectedOptions[0];
    if ((!cur || cur.hidden) && firstVisible) sel.value = firstVisible.value;
  });
}

// 异步加载注册用户区块
async function loadServerUsersPanel() {
  const body = document.getElementById('srvUsersBody');
  const countEl = document.getElementById('srvUsersCount');
  if (!body) return;
  loadServerUsersStats(); // 先按缓存渲染（首次为空则显示占位），随后按最新数据重算
  try {
    const users = await fetchServerUsers();
    window.__serverUsers = users;
    loadServerUsersStats(); // 统计卡片按刚拿到的用户数据本地计算，保证「卡片数字 = 点击后筛出的条数」
    if (countEl) countEl.textContent = `(${users.length} 人)`;
    if (users.length === 0) {
      body.innerHTML = `暂无注册用户。选手手机扫码注册后自动显示在这里。<br>
        <span style="font-size:12px;">选手端地址：<code id="srvEmptyUrl" style="background: var(--color-bg-2); padding: 2px 6px; border-radius: 4px;">获取中…</code></span>`;
      // 异步填充可访问地址
      getPublicBaseUrl().then(base => {
        const el = document.getElementById('srvEmptyUrl');
        if (el) el.textContent = base + '/';
      }).catch(() => {});
      return;
    }
    const _storeTag = memberStoreColTag();
    const _balLbl = _storeTag ? `余额（${_storeTag}）` : '余额';
    const _tkLbl = _storeTag ? `门票（${_storeTag}）` : '门票';
    let t = '';
    if ((__storeList || []).length > 1) {
      // 多门店：明确「余额/门票」列是哪家店的口径，并指引查看各门店资产的位置
      t += `<div class="bulk-hint" style="padding:0 2px 10px;line-height:1.7;">
        🏬 多门店：本表「${escapeHtml(_balLbl)} / ${escapeHtml(_tkLbl)}」为 <b>${escapeHtml(_storeTag || '主店')}</b> 口径；
        各门店资产见会员名下的门店摘要，或点会员名打开「选手档案」查看全部门店。
        「月票 / 冠军卡 / 邀请函」为全平台通用资产，不绑门店。
      </div>`;
    }
    t += `<div class="table-scroll"><table class="data-table member-table">
      <thead><tr>
        <th>会员</th>
        <th class="ta-right">${escapeHtml(_balLbl)}</th>
        <th class="ta-right">${escapeHtml(_tkLbl)}</th>
        <th class="ta-right">月票</th>
        <th class="ta-right">冠军卡</th>
        <th class="ta-right">邀请函</th>
        <th>段位/积分</th>
        <th class="ta-right">操作</th>
      </tr></thead>
      <tbody id="srvUsersGrid">`;
    for (const u of users) {
      const disabledBadge = u.disabled ? ' <span class="badge badge-finished">已禁用</span>' : ' <span class="badge badge-registered">线上</span>';
      const memberNo = u.memberNo ? String(u.memberNo).padStart(7, '0') : '-';
      const stats = u.stats || { points: 0, participations: 0, cashes: 0, wins: 0 };
      const tier = u.tier || null;
      // 头像安全渲染：仅白名单 dataURL 才按图片显示，否则回退首字母/emoji（防 XSS 注入）
      const isSafeImg = !!(u.avatar && /^data:image\/(png|jpe?g|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(u.avatar));
      const avatarText = u.avatar && !isSafeImg && u.avatar.length <= 20 ? u.avatar : (u.nickname || '?').charAt(0);
      const avatarHtml = isSafeImg
        ? `<img src="${u.avatar}" style="width:34px;height:34px;border-radius:50%;object-fit:cover;">`
        : `<span style="display:inline-flex;width:34px;height:34px;border-radius:50%;align-items:center;justify-content:center;background:var(--color-bg-2);border:1px solid var(--color-border);font-size:14px;font-weight:700;">${escapeHtml(avatarText)}</span>`;
      const invs = u.invitations || [];
      const invUnused = invs.filter(x => !x.used).length;
      const suTopName = `<strong>${escapeHtml(u.nickname)}</strong>${disabledBadge}`;
      const suSub = `<span class="mn-id"><code>#${memberNo}</code></span><span class="mn-account"><code>@${escapeHtml(u.username || '-')}</code></span>`;
      // 口径一致：段位与积分都取「当前赛季」（段位由本赛季积分评级）；同时给出总积分便于对照
      const _suS = (stats && stats.season) || {};
      const _suL = (stats && stats.lifetime) || {};
      const _suSPts = (typeof _suS.points === 'number') ? _suS.points : (stats.points || 0);
      const _suLPts = (typeof _suL.points === 'number') ? _suL.points : (stats.points || 0);
      const _suTag = (u.seasonId && u.seasonId !== '__all__') ? (u.seasonName || '本赛季') : '累计';
      const suTier = tier
        ? `<span class="badge" style="color:${tier.tierColor};border:1px solid ${tier.tierColor};">${tier.tierIcon} ${tier.tierName}</span>
           <div style="font-size:11px;color:var(--color-text-dim);margin-top:3px;white-space:nowrap;">${escapeHtml(_suTag)} ${_suSPts} 分 · 总 ${_suLPts} 分</div>`
        : `<div style="font-size:12px;white-space:nowrap;">${escapeHtml(_suTag)} ${_suSPts} 分 · 总 ${_suLPts} 分</div>`;
      t += memberRowHtml({
        avatarHtml,
        topName: suTopName,
        subLine: suSub,
        storeLine: storeAssetsLineHtml(u),
        nameOnclick: `showAdminPlayerProfile('${u.id}')`,
        balance: u.balance,
        tickets: u.tickets,
        monthly: u.monthlyTickets,
        champion: u.championCards,
        invites: `${invUnused}/${invs.length}`,
        tierHtml: suTier,
        menuHtml: rowMenuHtml('su_' + u.id, [
          { label: '充值', cls: 'btn-primary', onclick: `showServerRechargeModal('${u.id}')` },
          { label: '扣余额', cls: 'btn-warning', onclick: `showServerDeductBalanceModal('${u.id}')` },
          { label: '发门票', onclick: `showServerIssueTicketModal('${u.id}')` },
          { label: '发月票', onclick: `showServerIssueTicketModal('${u.id}','monthly')` },
          { label: '扣门票', cls: 'btn-warning', onclick: `showServerDeductTicketModal('${u.id}')` },
          { label: '扣月票', cls: 'btn-warning', onclick: `showServerDeductTicketModal('${u.id}','monthly')` },
          { label: '发冠军卡', onclick: `showServerIssueTicketModal('${u.id}','champion')` },
          { label: '扣冠军卡', cls: 'btn-warning', onclick: `showServerDeductTicketModal('${u.id}','champion')` },
          { label: '发邀请函', cls: 'btn-gold', onclick: `showInvitationIssueModal('srv_${u.id}')` },
          { label: '邀请函管理', onclick: `showInvitationManageModal('srv_${u.id}')` },
          { label: '查看流水', onclick: `showServerMemberTransactions('${u.id}')` },
          { label: '查看战绩', onclick: `showAdminPlayerProfile('${u.id}')` },
          { label: '重置密码', onclick: `showResetUserPasswordModal('${u.id}')` },
          ...(u.emailVerified ? [{ label: '邮箱通知', cls: 'btn-info', onclick: `showMemberEmailModal('${u.id}')` }] : []),
          ...(isSuperAdminMe() ? [
            { label: '编辑', onclick: `showEditUserModal('${u.id}')` },
            u.disabled
              ? { label: '启用账号', cls: 'btn-success', onclick: `serverToggleUserStatus('${u.id}')` }
              : { label: '禁用账号', cls: 'btn-warning', onclick: `serverToggleUserStatus('${u.id}')` },
            { label: '删除账号', cls: 'btn-danger', onclick: `serverDeleteUser('${u.id}')` },
          ] : []),
        ], u.nickname),
      }, u);
    }
    t += '</tbody></table></div>';
    body.innerHTML = t;
    applyMemberFilters();
  } catch (e) {
    body.innerHTML = `加载失败：${escapeHtml(e.message)}（请确认服务器已启动并在「系统设置」中连接）`;
  }
}

// —— 会员统计：新增用户 / 活跃用户 是两种口径，卡片分别展示且都可点击筛选 ——
// 活跃 = 该窗口内有登录记录（lastLoginAt，缺省回退注册时间）；新增 = 该窗口内注册。
// 一律按本机用户数据计算，保证「卡片上的数字 = 点击后筛出的行数」完全一致。
const MEMBER_WINDOWS = [
  { key: 'today', label: '今日' }, { key: 'week', label: '本周' }, { key: 'month', label: '本月' },
  { key: 'quarter', label: '本季度' }, { key: 'year', label: '本年' }, { key: 'total', label: '累计' },
];
function memberWindowStart(key, now) {
  const d = new Date(now || Date.now());
  const DAY = 86400000;
  const sod = (t) => { const x = new Date(t); x.setHours(0, 0, 0, 0); return x.getTime(); };
  const today = sod(d.getTime());
  const m = {
    today,
    week: today - ((d.getDay() + 6) % 7) * DAY,
    month: (() => { const x = new Date(d); x.setDate(1); x.setHours(0, 0, 0, 0); return x.getTime(); })(),
    quarter: (() => { const x = new Date(d); x.setMonth(Math.floor(x.getMonth() / 3) * 3, 1); x.setHours(0, 0, 0, 0); return x.getTime(); })(),
    year: (() => { const x = new Date(d); x.setMonth(0, 1); x.setHours(0, 0, 0, 0); return x.getTime(); })(),
    total: 0,
  };
  return m[key] || 0;
}
function notifyEnabledUser(u) {
  const n = (u && u.emailNotify) || null;
  if (!n) return false;
  return !!n.balanceConsume || !!(n.subscribeFreq && n.subscribeFreq !== 'none');
}
function memberWindowStat(users, key) {
  const start = memberWindowStart(key);
  const enabled = (users || []).filter(u => !u.disabled);
  return {
    newUsers: enabled.filter(u => { const t = Date.parse(u.createdAt || ''); return !isNaN(t) && t >= start; }).length,
    activeUsers: enabled.filter(u => { const t = Date.parse(u.lastLoginAt || u.createdAt || ''); return !isNaN(t) && t >= start; }).length,
  };
}
// 筛选状态：{ win, kind, label }，kind = '' | new | active | enabled | disabled | verified | notify
let __memberFilter = { win: '', kind: '', label: '' };
function setMemberFilter(win, kind, label) {
  const same = __memberFilter.win === win && __memberFilter.kind === kind;
  __memberFilter = same ? { win: '', kind: '', label: '' } : { win, kind, label };
  loadServerUsersStats();
  applyMemberFilters();
  if (__memberFilter.kind) showToast('已筛选：' + __memberFilter.label + '，再次点击卡片可取消', 'info');
}
function clearMemberFilter() {
  __memberFilter = { win: '', kind: '', label: '' };
  loadServerUsersStats();
  applyMemberFilters();
}

async function loadServerUsersStats() {
  const el = document.getElementById('srvUsersStats');
  if (!el) return;
  const users = window.__serverUsers || null;
  if (!users) { el.innerHTML = '<div style="color:var(--color-text-dim);font-size:12px;">正在统计…</div>'; return; }
  const f = __memberFilter;
  const on = (win, kind) => (f.win === win && f.kind === kind) ? ' uc-on' : '';
  // 一张期间卡片 = 标题 + 两个独立可点数字（新增用户 / 活跃用户）
  const winCard = (w) => {
    const st = memberWindowStat(users, w.key);
    return `<div class="ucard${f.win === w.key ? ' uc-active' : ''}">
      <div class="uc-title">${w.label}</div>
      <div class="uc-nums">
        <button class="uc-num uc-blue${on(w.key, 'new')}" onclick="setMemberFilter('${w.key}','new','${w.label}新增用户')">
          <span class="uc-v">${st.newUsers}</span><span class="uc-k">新增用户</span>
        </button>
        <button class="uc-num uc-green${on(w.key, 'active')}" onclick="setMemberFilter('${w.key}','active','${w.label}活跃用户')">
          <span class="uc-v">${st.activeUsers}</span><span class="uc-k">活跃用户</span>
        </button>
      </div>
    </div>`;
  };
  const sum = {
    total: users.length,
    enabled: users.filter(u => !u.disabled).length,
    disabled: users.filter(u => u.disabled).length,
    verified: users.filter(u => u.emailVerified).length,
    notify: users.filter(notifyEnabledUser).length,
  };
  const chip = (label, val, kind, cls) =>
    `<button class="uc-num ${cls}${on('total', kind)}" onclick="setMemberFilter('total','${kind}','${label}')">
      <span class="uc-v">${val}</span><span class="uc-k">${label}</span>
    </button>`;
  el.innerHTML = MEMBER_WINDOWS.map(winCard).join('')
    + `<div class="ucard uc-sum${f.win === 'total' ? ' uc-active' : ''}">
        <div class="uc-title">用户汇总 · 点数字即筛选</div>
        <div class="uc-nums">
          ${chip('总用户', sum.total, 'enabled', 'uc-gold')}
          ${chip('禁用', sum.disabled, 'disabled', 'uc-red')}
          ${chip('邮箱验证', sum.verified, 'verified', 'uc-blue')}
          ${chip('已开通知', sum.notify, 'notify', 'uc-green')}
        </div>
      </div>`
    + (f.kind ? `<div class="uc-filterbar">当前筛选：<b>${escapeHtml(f.label)}</b>（${users.filter(u => memberFilterMatch(u)).length} 人）
        <button class="btn btn-sm" onclick="clearMemberFilter()">&#8635; 取消筛选</button></div>` : '');
}

// 行级筛选：期间/状态 + 关键词同时生效
function memberFilterMatch(u) {
  const f = __memberFilter;
  if (!f.kind) return true;
  if (f.kind === 'disabled') return !!u.disabled;
  if (f.kind === 'enabled') return !u.disabled;
  if (u.disabled) return false; // 其余指标与统计口径一致：不含已禁用账号
  if (f.kind === 'new') { const t = Date.parse(u.createdAt || ''); return !isNaN(t) && t >= memberWindowStart(f.win); }
  if (f.kind === 'active') { const t = Date.parse(u.lastLoginAt || u.createdAt || ''); return !isNaN(t) && t >= memberWindowStart(f.win); }
  if (f.kind === 'verified') return !!u.emailVerified;
  if (f.kind === 'notify') return notifyEnabledUser(u);
  return true;
}
function rowMatchesMemberFilter(tr) {
  const f = __memberFilter;
  if (!f.kind) return true;
  const dis = tr.dataset.disabled === '1';
  if (f.kind === 'disabled') return dis;
  if (f.kind === 'enabled') return !dis;
  if (dis) return false;
  const start = memberWindowStart(f.win);
  if (f.kind === 'new') { const t = Date.parse(tr.dataset.created || ''); return !isNaN(t) && t >= start; }
  if (f.kind === 'active') { const t = Date.parse(tr.dataset.login || ''); return !isNaN(t) && t >= start; }
  if (f.kind === 'verified') return tr.dataset.verified === '1';
  if (f.kind === 'notify') return tr.dataset.notify === '1';
  return true;
}
// 会员区统一筛选入口（搜索框 oninput 与统计卡片点击都走这里）
function applyMemberFilters() {
  const kw = (window.__memberKeyword || '').trim().toLowerCase();
  const localRows = [...document.querySelectorAll('#localMemberGrid .member-row')];
  const srvRows = [...document.querySelectorAll('#srvUsersGrid .member-row')];
  srvRows.forEach(tr => {
    const byKw = !kw || (tr.textContent || '').toLowerCase().includes(kw);
    tr.style.display = (byKw && rowMatchesMemberFilter(tr)) ? '' : 'none';
  });
  // 本地会员没有「注册/登录时间」口径，期间筛选生效时统一隐藏，避免口径混用
  const periodOn = !!__memberFilter.kind && !['enabled', 'disabled'].includes(__memberFilter.kind);
  localRows.forEach(tr => {
    const byKw = !kw || (tr.textContent || '').toLowerCase().includes(kw);
    tr.style.display = (byKw && !periodOn) ? '' : 'none';
  });
  const shown = srvRows.filter(tr => tr.style.display !== 'none').length;
  const counter = document.getElementById('srvUsersCount');
  if (counter && window.__serverUsers) {
    counter.textContent = __memberFilter.kind || kw ? `（筛出 ${shown} / 共 ${window.__serverUsers.length} 人）` : `(${window.__serverUsers.length} 人)`;
  }
}

// 管理员帮用户重置登录密码 =======
function showResetUserPasswordModal(userId) {
  const users = window.__serverUsers || [];
  const u = users.find(x => x.id === userId);
  if (!u) return;
  showModal({
    title: `重置密码 - ${u.nickname}`,
    body: `
      <div class="form-group">
        <label class="form-label">新登录密码（至少 6 位）</label>
        <div class="pw-wrap"><input class="input" type="password" id="rup_password" placeholder="设置用户的新密码" autocomplete="new-password"><button type="button" class="pw-eye" onclick="togglePw('rup_password', this)" title="显示/隐藏">&#128065;</button></div>
      </div>
      <div class="bulk-hint" style="margin-top: 8px;">重置后该用户需要重新登录，操作将记录到操作日志。</div>
    `,
    footer: `
      <button class="btn" onclick="closeModal()">取消</button>
      <button class="btn btn-primary" onclick="submitResetUserPassword('${u.id}')">确认重置</button>
    `,
  });
}

async function submitResetUserPassword(userId) {
  const password = document.getElementById('rup_password').value;
  if (password.length < 6) return showToast('新密码至少 6 位', 'error');
  try {
    await adminApi('/api/admin/reset-password', { method: 'POST', body: JSON.stringify({ userId, newPassword: password }) });
    closeModal();
    showToast('密码已重置（该用户需重新登录）', 'success');
  } catch (e) {
    showToast(e.message || '重置失败', 'error');
  }
}

// 禁用 / 启用注册用户
async function serverToggleUserStatus(userId) {
  if (!isSuperAdminMe()) {
    showToast('仅超级管理员可禁用/启用用户', 'warning');
    return;
  }
  const users = window.__serverUsers || [];
  const u = users.find(x => x.id === userId);
  if (!u) return;
  const nextDisabled = !u.disabled;
  showConfirmModal(
    nextDisabled ? '确认禁用' : '确认启用',
    nextDisabled
      ? `禁用后「${u.nickname}」将无法登录、无法报名/退赛/Rebuy，确定禁用吗？`
      : `确定恢复「${u.nickname}」的账号吗？`,
    async () => {
      try {
        await adminApi('/api/admin/set-user-status', {
          method: 'POST',
          body: JSON.stringify({ userId, disabled: nextDisabled }),
        });
        showToast(nextDisabled ? '账号已禁用' : '账号已启用', 'success');
        renderMemberManagement(document.getElementById('headerActions'), document.getElementById('mainBody'));
      } catch (e) {
        showToast(e.message, 'error');
      }
    }
  );
}

// 删除注册用户（彻底移除账号与流水；仅超级管理员可操作）
function serverDeleteUser(userId) {
  if (!isSuperAdminMe()) {
    showToast('仅超级管理员可删除用户', 'warning');
    return;
  }
  const users = window.__serverUsers || [];
  const u = users.find(x => x.id === userId);
  if (!u) return;
  showConfirmModal('确认删除用户', `确定要删除「${u.nickname}」的账号吗？<br><span style="font-size:12px;color:var(--color-text-dim);">删除后账号、余额、门票与历史流水将全部移除，无法恢复！</span>`, async () => {
    try {
      await adminApi('/api/admin/delete-user', {
        method: 'POST',
        body: JSON.stringify({ userId }),
      });
      showToast('用户已删除', 'success');
      renderMemberManagement(document.getElementById('headerActions'), document.getElementById('mainBody'));
    } catch (e) {
      showToast(e.message, 'error');
    }
  });
}

// 添加会员弹窗
function showAddMemberModal() {
  showModal({
    title: '添加会员',
    body: `
      ${getAdminAvatarPickerHtml('', 'am')}
      <div class="form-row">
        <div class="form-group">
          <label class="form-label">姓名</label>
          <input class="input" id="am_name" placeholder="会员姓名" autofocus>
        </div>
        <div class="form-group">
          <label class="form-label">昵称 (选填)</label>
          <input class="input" id="am_nickname" placeholder="默认与姓名一致">
        </div>
      </div>
      <div class="form-row">
        <div class="form-group">
          <label class="form-label">电话 (选填)</label>
          <input class="input" id="am_phone" placeholder="手机号">
        </div>
        <div class="form-group">
          <label class="form-label">编号</label>
          <div style="padding: 8px 0; color: var(--color-text-dim);">系统自动分配（递增）</div>
        </div>
      </div>
      <div class="form-row">
        <div class="form-group">
          <label class="form-label">初始余额 (¥)</label>
          <input class="input" type="number" id="am_balance" value="0">
        </div>
        <div class="form-group">
          <label class="form-label">初始门票</label>
          <input class="input" type="number" id="am_tickets" value="0">
        </div>
      </div>
    `,
    footer: `
      <button class="btn" onclick="closeModal()">取消</button>
      <button class="btn btn-primary" onclick="addMemberFromForm()">保存</button>
    `,
  });
}

function addMemberFromForm() {
  const name = document.getElementById('am_name').value.trim();
  if (!name) {
    showToast('请输入会员姓名', 'error');
    return;
  }
  const nickname = (document.getElementById('am_nickname').value || name).trim() || name;
  const member = Store.addMember({
    name,
    nickname,
    phone: document.getElementById('am_phone').value.trim(),
    avatar: (document.getElementById('amAvatarValue').value || '').trim(),
    balance: parseInt(document.getElementById('am_balance').value) || 0,
    tickets: parseInt(document.getElementById('am_tickets').value) || 0,
  });
  if (member) {
    if (member.balance > 0) {
      Store.addTransaction({ memberId: member.id, type: 'recharge', amount: member.balance, desc: '初始充值' });
    }
    if (member.tickets > 0) {
      Store.addTransaction({ memberId: member.id, type: 'ticket_issue', amount: 0, ticketCount: member.tickets, desc: '初始发放' });
    }
    Store.broadcastMembers();
    logLocalOp('add_member', `添加本地会员「${member.name}」（电话 ${member.phone || '-'}，初始余额 ¥${member.balance || 0}/门票 ${member.tickets || 0} 张）`, member.name);
    closeModal();
    showToast('会员已添加', 'success');
    renderMemberManagement(document.getElementById('headerActions'), document.getElementById('mainBody'));
  }
}

function showEditMemberModal(mid) {
  const m = Store.getMember(mid);
  if (!m) return;
  showModal({
    title: '编辑会员',
    body: `
      ${getAdminAvatarPickerHtml(m.avatar || '', 'em')}
      <div class="form-row">
        <div class="form-group">
          <label class="form-label">姓名</label>
          <input class="input" id="em_name" value="${escapeAttr(m.name)}">
        </div>
        <div class="form-group">
          <label class="form-label">昵称</label>
          <input class="input" id="em_nickname" value="${escapeAttr(m.nickname || m.name)}" placeholder="默认与姓名一致">
        </div>
      </div>
      <div class="form-row">
        <div class="form-group">
          <label class="form-label">电话</label>
          <input class="input" id="em_phone" value="${escapeAttr(m.phone || '')}">
        </div>
        <div class="form-group">
          <label class="form-label">编号</label>
          <div style="padding: 8px 0; color: var(--color-text-dim);">#${String(m.memberNo || 0).padStart(7, '0')}（系统自动分配）</div>
        </div>
      </div>
      <div style="color: var(--color-text-dim); font-size: 13px; margin-top: 8px;">
        余额 / 门票 / 月票 / 冠军卡 / 积分 / 段位请通过「充值」「发门票」等操作调整，此处仅修改基础信息。
      </div>
    `,
    footer: `
      <button class="btn" onclick="closeModal()">取消</button>
      <button class="btn btn-primary" onclick="updateMemberFromForm('${mid}')">保存</button>
    `,
  });
}

function updateMemberFromForm(mid) {
  const name = document.getElementById('em_name').value.trim();
  if (!name) {
    showToast('请输入会员姓名', 'error');
    return;
  }
  const nickname = (document.getElementById('em_nickname').value || name).trim() || name;
  const phone = document.getElementById('em_phone').value.trim();
  const avatar = (document.getElementById('emAvatarValue').value || '').trim();
  Store.updateMember(mid, { name, nickname, phone, avatar });
  // 同步头像/昵称到该会员已报名的所有未结束比赛，确保大屏/选手端实时刷新
  Store.syncMemberToTournaments(mid, { name, nickname, phone, avatar });
  Store.broadcastMembers();
  logLocalOp('edit_member', `编辑本地会员「${name}」（电话 ${phone || '-'}，昵称 ${nickname}）`, name);
  closeModal();
  showToast('会员已更新', 'success');
  renderMemberManagement(document.getElementById('headerActions'), document.getElementById('mainBody'));
}

// 查看本地会员战绩
function showLocalMemberStats(memberId) {
  const m = Store.getMember(memberId);
  if (!m) return showToast('会员不存在', 'error');
  const all = (typeof Store.getAllTournaments === 'function') ? Store.getAllTournaments() : [];
  const played = all.filter(t => (t.players || []).some(p => p.memberId === memberId));
  const finished = played.filter(t => t.status === 'finished');
  const memberNoFmt = m.memberNo ? String(m.memberNo).padStart(7, '0') : '-';
  const tier = (typeof Store.computeLocalTier === 'function') ? Store.computeLocalTier(m.points || 0) : null;
  const tierBadge = tier
    ? `<span class="badge" style="color:${tier.tierColor};border:1px solid ${tier.tierColor};">${tier.tierIcon} ${tier.tierName}</span>`
    : '';
  // 头像安全渲染
  const isSafeImg = !!(m.avatar && /^data:image\/(png|jpe?g|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(m.avatar));
  const avatarText = m.avatar && !isSafeImg && m.avatar.length <= 20 ? m.avatar : (m.name || '?').charAt(0);
  const avatarHtml = isSafeImg
    ? `<img src="${m.avatar}" style="width:56px;height:56px;border-radius:50%;object-fit:cover;">`
    : `<div style="width:56px;height:56px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-size:24px;font-weight:700;background:var(--color-bg-2);border:2px solid var(--color-border);">${escapeHtml(avatarText)}</div>`;
  // 近期战绩（最多 10 条；与线上保持口径一致）
  const detail = finished.map(t => {
    const st = Store.getFinalStandings(t.id);
    const row = st.find(x => x.memberId === memberId);
    if (!row) return null;
    const rw = Store.computePlayerReward(t, row.position);
    return {
      tournamentId: t.id,
      tournamentName: t.name || '未命名',
      date: t.finishedAt || '',
      totalPlayers: (t.players || []).length,
      position: row.position,
      ticketsAwarded: rw.tickets || 0,
      points: rw.points || 0,
    };
  }).filter(Boolean).sort((a, b) => (a.date < b.date ? 1 : -1));
  let champion = 0, inMoney = 0;
  finished.forEach(t => {
    const st = Store.getFinalStandings(t.id);
    const row = st.find(x => x.memberId === memberId);
    if (!row) return;
    const rw = Store.computePlayerReward(t, row.position);
    if (row.position === 1) champion++;
    if (rw.inPayout || (t.payoutPlaces && row.position <= t.payoutPlaces)) inMoney++;
  });
  const recentRows = detail.slice(0, 10).map(rec => `
    <div style="display:flex;justify-content:space-between;align-items:center;padding:8px 0;border-bottom:1px dashed var(--color-border);">
      <div>
        <div style="font-size:13px;font-weight:600;">${escapeHtml(rec.tournamentName)}</div>
        <div style="font-size:11px;color:var(--color-text-dim);">${new Date(rec.date).toLocaleDateString('zh-CN')} · ${rec.totalPlayers}人参赛</div>
      </div>
      <div style="text-align:right;">
        <div style="font-size:13px;font-weight:700;${rec.position === 1 ? 'color:var(--color-gold);' : ''}">${rec.position === 1 ? '🏆 冠军' : `第${rec.position}名`}</div>
        <div style="font-size:11px;color:var(--color-text-dim);">${rec.ticketsAwarded ? `🎫+${rec.ticketsAwarded} ` : ''}${rec.points ? `⭐+${rec.points}` : ''}</div>
      </div>
    </div>`).join('');
  showModal({
    title: '选手档案',
    body: `
      <div style="text-align:center;">
        <div style="display:flex;justify-content:center;">${avatarHtml}</div>
        <div style="font-size:18px;font-weight:700;margin-top:10px;">${escapeHtml(m.name)} <span style="color:var(--color-text-dim);font-size:12px;">#${memberNoFmt}</span></div>
        ${m.nickname && m.nickname !== m.name ? `<div style="margin-top:2px;color:var(--color-text-dim);font-size:12px;">@${escapeHtml(m.nickname)}</div>` : ''}
        <div style="margin-top:6px;">${tierBadge} <span class="badge badge-registered">${escapeHtml(m.phone || '')}</span>${m.disabled ? ' <span class="badge badge-finished">已禁用</span>' : ''}</div>
        <div style="display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin-top:14px;">
          <div style="background:var(--color-bg-2);border-radius:8px;padding:10px 4px;"><div style="font-size:20px;font-weight:800;color:var(--color-gold);">${m.points || 0}</div><div style="font-size:11px;color:var(--color-text-dim);">总积分</div></div>
          <div style="background:var(--color-bg-2);border-radius:8px;padding:10px 4px;"><div style="font-size:20px;font-weight:800;">${played.length}</div><div style="font-size:11px;color:var(--color-text-dim);">总参赛</div></div>
          <div style="background:var(--color-bg-2);border-radius:8px;padding:10px 4px;"><div style="font-size:20px;font-weight:800;">${inMoney}</div><div style="font-size:11px;color:var(--color-text-dim);">总进圈</div></div>
          <div style="background:var(--color-bg-2);border-radius:8px;padding:10px 4px;"><div style="font-size:20px;font-weight:800;color:var(--color-gold);">${champion}</div><div style="font-size:11px;color:var(--color-text-dim);">总冠军</div></div>
        </div>
        <div style="font-size:11px;color:var(--color-text-dim);margin-top:8px;">上排为<b>总计</b>（本地会员按全部赛事累计统计，无赛季维度；分赛季积分排名见「榜单排名」页）。</div>
      </div>
      <div style="font-size:14px;font-weight:600;margin-top:16px;">&#128202; 最近战绩（${detail.length} 场）</div>
      ${detail.length === 0
        ? `<div style="text-align:center;color:var(--color-text-dim);padding:16px;font-size:13px;">暂无比赛记录</div>`
        : recentRows}
    `,
    footer: `<button class="btn" onclick="closeModal()">关闭</button>`,
  });
}

// 重置本地会员登录密码（与线上用户“重置密码”能力对齐；本机会员预留登录凭据）
async function hashLocalPassword(pwd) {
  const raw = 'pokerclub:' + pwd;
  try {
    if (window.crypto && window.crypto.subtle) {
      const buf = await window.crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw));
      return 'sha256_' + Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
    }
  } catch (e) { /* 非安全上下文走降级散列 */ }
  let h = 5381;
  for (let i = 0; i < raw.length; i++) h = ((h << 5) + h + raw.charCodeAt(i)) >>> 0;
  return 'djb2_' + h.toString(36);
}
function showLocalResetPwd(memberId) {
  const m = Store.getMember(memberId);
  if (!m) return showToast('会员不存在', 'error');
  showModal({
    title: `重置密码 - ${m.name}`,
    body: `
      <div class="form-group">
        <label class="form-label">新登录密码（至少 6 位）</label>
        <div class="pw-wrap">
          <input class="input" type="password" id="lrp_pwd" placeholder="为本机会员设置登录密码">
          <button type="button" class="pw-eye" onclick="togglePw('lrp_pwd', this)" title="显示/隐藏">&#128065;</button>
        </div>
      </div>
      <div class="bulk-hint" style="margin-top:6px;">本机维护的会员密码将一并同步到服务器镜像；若该会员日后注册线上账号，可用同一手机号关联。</div>
    `,
    footer: `
      <button class="btn" onclick="closeModal()">取消</button>
      <button class="btn btn-primary" onclick="submitLocalResetPwd('${memberId}')">确认重置</button>
    `,
  });
}
async function submitLocalResetPwd(memberId) {
  const m = Store.getMember(memberId);
  const pwd = document.getElementById('lrp_pwd').value;
  if (!m || !pwd || pwd.length < 6) return showToast('新密码至少 6 位', 'error');
  const hash = await hashLocalPassword(pwd);
  Store.updateMember(memberId, { passwordHash: hash });
  logLocalOp('reset_user_password', `重置本地会员「${m.name}」（电话 ${m.phone || '-'}）的登录密码`, m.name);
  showToast(`已重置「${m.name}」的登录密码`, 'success');
  closeModal();
}

// 禁用 / 启用本地会员（与线上用户禁用口径一致，仅超管菜单可见；函数级二次守卫）
function toggleLocalMemberStatus(memberId) {
  if (!isSuperAdminMe()) { showToast('仅超级管理员可禁用/启用会员', 'warning'); return; }
  const m = Store.getMember(memberId);
  if (!m) return;
  const next = !m.disabled;
  showConfirmModal(next ? '禁用会员' : '启用会员',
    `${next ? '禁用后该会员将无法报名参加新比赛' : '启用后恢复可报名'}，确定${next ? '禁用' : '启用'}「${escapeHtml(m.name)}」吗？`, () => {
      Store.updateMember(memberId, { disabled: next });
      logLocalOp(next ? 'disable_member' : 'enable_member', `${next ? '禁用' : '启用'}本地会员「${m.name}」（电话 ${m.phone || '-'}）`, m.name);
      showToast(next ? '会员已禁用' : '会员已启用', 'success');
      renderMemberManagement(document.getElementById('headerActions'), document.getElementById('mainBody'));
    });
}

function confirmDeleteMember(mid) {
  if (!isSuperAdminMe()) { showToast('仅超级管理员可删除会员（与线上注册用户删除权限一致）', 'warning'); return; }
  const m = Store.getMember(mid);
  if (!m) return;
  showConfirmModal('删除会员', `确定要删除会员「${m.name}」吗？其余额 ¥${m.balance}、门票 ${m.tickets} 张将一并清除，无法恢复！`, () => {
    Store.deleteMember(mid);
    Store.broadcastMembers();
    logLocalOp('delete_member', `删除本地会员「${m.name}」（电话 ${m.phone || '-'}）`, m.name);
    showToast('会员已删除', 'success');
    renderMemberManagement(document.getElementById('headerActions'), document.getElementById('mainBody'));
  });
}

// 充值弹窗（本地会员 + 线上注册用户）
function showRechargeModal(mid) {
  const members = Store.getMembers();
  const memberOptions = members.map(m =>
    `<option value="${m.id}" ${m.id === mid ? 'selected' : ''}>${escapeHtml(m.name)}（${escapeHtml(m.phone || '无电话')}·余额 ¥${m.balance || 0}）</option>`
  ).join('');

  showModal({
    title: '会员充值',
    body: `
      <div class="form-row">
        <div class="form-group">
          <label class="form-label">搜索用户（编号 / 手机号 / 昵称）</label>
          <input class="input" id="rm_search" placeholder="输入关键词快速定位">
        </div>
      </div>
      <div class="form-row">
        <div class="form-group">
          <label class="form-label">选择会员</label>
          <select id="rm_member">${memberOptions}</select>
        </div>
        <div class="form-group">
          <label class="form-label">充值金额 (¥)</label>
          <input class="input" type="number" id="rm_amount" value="100" min="1" style="font-size: 18px;">
        </div>
      </div>
      <div class="form-row">
        <div class="form-group" style="flex: 1;">
          <label class="form-label">备注 (选填)</label>
          <input class="input" id="rm_note" placeholder="例如: 微信转账">
        </div>
      </div>
      ${storeSelectHtml('rm_store', { label: '充值归属门店' })}
    `,
    footer: `
      <button class="btn" onclick="closeModal()">取消</button>
      <button class="btn btn-primary" onclick="rechargeFromForm()">确认充值</button>
    `,
  });

  // 异步追加线上注册用户选项（带编号/手机号便于搜索）
  appendServerUsersToSelect('rm_member', u => `${u.nickname}（#${String(u.memberNo || 0).padStart(7, '0')}·${u.phone || ''}·线上·余额 ¥${u.balance || 0}）`);
  enableSelectSearch('rm_member', 'rm_search');
}

function rechargeFromForm() {
  const raw = document.getElementById('rm_member').value;
  const amount = parseInt(document.getElementById('rm_amount').value) || 0;
  if (!raw) { showToast('请选择会员', 'error'); return; }
  if (amount <= 0) { showToast('请输入有效充值金额', 'error'); return; }
  const note = document.getElementById('rm_note').value.trim();

  if (raw.startsWith('srv_')) {
    // 线上注册用户：写入服务器账号（多门店：余额落到所选门店）
    adminApi('/api/admin/recharge', { method: 'POST', body: JSON.stringify({ userId: raw.slice(4), amount, note, storeId: readStoreSelect('rm_store') }) })
      .then(() => {
        closeModal();
        showToast(`充值成功：+¥${amount}`, 'success');
        renderMemberManagement(document.getElementById('headerActions'), document.getElementById('mainBody'));
      })
      .catch(e => showToast(e.message, 'error'));
    return;
  }
  Store.rechargeMember(raw, amount, note);
  Store.broadcastMembers();
  const memberName = (Store.getMember(raw) || {}).name || '';
  logLocalOp('recharge', `本地会员充值 ¥${amount}${note ? '（' + note + '）' : ''}`, memberName);
  // 大额充值实时告警超管（阈值与服务端保持一致）
  if (amount >= LARGE_RECHARGE_THRESHOLD) {
    adminApi('/api/admin/large-op-alert', { method: 'POST', body: JSON.stringify({ type: 'recharge', amount, target: memberName, note }) }).catch(() => {});
  }
  closeModal();
  showToast(`充值成功：+¥${amount}`, 'success');
  renderMemberManagement(document.getElementById('headerActions'), document.getElementById('mainBody'));
}

// 发门票/月票弹窗（本地会员 + 线上注册用户），kind 区分 ticket / monthly
function showIssueTicketModal(mid, kind) {
  kind = kind === 'monthly' ? 'monthly' : 'ticket';
  const label = kind === 'monthly' ? '月票' : '门票';
  const members = Store.getMembers();
  const memberOptions = members.map(m =>
    `<option value="${m.id}" ${m.id === mid ? 'selected' : ''}>${escapeHtml(m.name)}（${escapeHtml(m.phone || '无电话')}·${label} ${kind === 'monthly' ? (m.monthlyTickets || 0) : (m.tickets || 0)} 张）</option>`
  ).join('');

  showModal({
    title: `发放${label}`,
    body: `
      <div class="form-row">
        <div class="form-group">
          <label class="form-label">搜索用户（编号 / 手机号 / 昵称）</label>
          <input class="input" id="tm_search" placeholder="输入关键词快速定位">
        </div>
      </div>
      <div class="form-row">
        <div class="form-group">
          <label class="form-label">选择会员</label>
          <select id="tm_member">${memberOptions}</select>
        </div>
        <div class="form-group">
          <label class="form-label">${label}数量</label>
          <input class="input" type="number" id="tm_count" value="1" min="1">
        </div>
      </div>
      <div class="form-row">
        <div class="form-group" style="flex: 1;">
          <label class="form-label">备注 (选填)</label>
          <input class="input" id="tm_note" placeholder="例如: 月卡赠送">
        </div>
      </div>
      ${kind === 'ticket' ? storeSelectHtml('tm_store', { label: '门票归属门店', tip: '门店门票仅本店可用（月票 / 冠军卡为全平台通用，不受门店限制）' }) : ''}
    `,
    footer: `
      <button class="btn" onclick="closeModal()">取消</button>
      <button class="btn btn-primary" onclick="issueTicketFromForm('${kind}')">确认发放</button>
    `,
  });

  appendServerUsersToSelect('tm_member', u => `${u.nickname}（#${String(u.memberNo || 0).padStart(7, '0')}·${u.phone || ''}·线上·${label} ${kind === 'monthly' ? (u.monthlyTickets || 0) : (u.tickets || 0)} 张）`);
  enableSelectSearch('tm_member', 'tm_search');
}

function issueTicketFromForm(kind) {
  kind = kind === 'monthly' ? 'monthly' : 'ticket';
  const label = kind === 'monthly' ? '月票' : '门票';
  const raw = document.getElementById('tm_member').value;
  const count = parseInt(document.getElementById('tm_count').value) || 0;
  if (!raw) { showToast('请选择会员', 'error'); return; }
  if (count <= 0) { showToast(`请输入有效${label}数量`, 'error'); return; }
  const note = document.getElementById('tm_note').value.trim();

  if (raw.startsWith('srv_')) {
    const payload = { userId: raw.slice(4), count, note, kind };
    if (kind === 'ticket') payload.storeId = readStoreSelect('tm_store'); // 门店门票落到所选门店
    adminApi('/api/admin/issue-ticket', { method: 'POST', body: JSON.stringify(payload) })
      .then(() => {
        closeModal();
        showToast(`${label}发放成功：+${count} 张`, 'success');
        renderMemberManagement(document.getElementById('headerActions'), document.getElementById('mainBody'));
      })
      .catch(e => showToast(e.message, 'error'));
    return;
  }
  if (kind === 'monthly') Store.issueMonthlyTicket(raw, count, note);
  else Store.issueTicket(raw, count, note);
  Store.broadcastMembers();
  const memberName = (Store.getMember(raw) || {}).name || '';
  logLocalOp(kind === 'monthly' ? 'issue_monthly_ticket' : 'issue_ticket',
    `给本地会员送${label} ${count} 张${note ? '（' + note + '）' : ''}`, memberName);
  // 大额发放门票实时告警超管（阈值与服务端保持一致）
  if (count >= LARGE_TICKET_THRESHOLD) {
    adminApi('/api/admin/large-op-alert', { method: 'POST', body: JSON.stringify({ type: kind === 'monthly' ? 'monthly' : 'ticket', count, target: memberName, note }) }).catch(() => {});
  }
  closeModal();
  showToast(`${label}发放成功：+${count} 张`, 'success');
  renderMemberManagement(document.getElementById('headerActions'), document.getElementById('mainBody'));
}

// 批量扣减门票 / 月票（顶部按钮触发）：先选会员再扣减 =======
function showBatchDeductTicketModal(kind) {
  kind = kind === 'monthly' ? 'monthly' : (kind === 'champion' ? 'champion' : 'ticket');
  const label = kind === 'monthly' ? '月票' : (kind === 'champion' ? '冠军卡' : '门票');
  const curOf = m => kind === 'monthly' ? (m.monthlyTickets || 0) : (kind === 'champion' ? (m.championCards || 0) : (m.tickets || 0));
  const members = Store.getMembers();
  const memberOptions = members.map(m =>
    `<option value="${m.id}">${escapeHtml(m.name)}（${escapeHtml(m.phone || '无电话')}·${label} ${curOf(m)} 张）</option>`
  ).join('');
  showModal({
    title: `扣减${label}`,
    body: `
      <div class="form-row">
        <div class="form-group">
          <label class="form-label">搜索用户（编号 / 手机号 / 昵称）</label>
          <input class="input" id="bdm_search" placeholder="输入关键词快速定位">
        </div>
      </div>
      <div class="form-row">
        <div class="form-group">
          <label class="form-label">选择会员</label>
          <select id="bdm_member">${memberOptions}</select>
        </div>
        <div class="form-group">
          <label class="form-label">扣减数量</label>
          <input class="input" type="number" id="bdm_count" value="1" min="1">
        </div>
      </div>
      <div class="form-row">
        <div class="form-group" style="flex: 1;">
          <label class="form-label">备注 (选填)</label>
          <input class="input" id="bdm_note" placeholder="例如: 违规扣除 / 赛事调整">
        </div>
      </div>
      <div class="bulk-hint" style="margin-top: 8px;">扣减将记录到该会员流水；票面不足时自动扣至 0。</div>
      ${kind === 'ticket' ? storeSelectHtml('bdm_store', { label: '扣减门店', tip: '仅扣减所选门店的门店门票（月票 / 冠军卡为全平台通用）' }) : ''}
    `,
    footer: `
      <button class="btn" onclick="closeModal()">取消</button>
      <button class="btn btn-warning" onclick="batchDeductTicketFromForm('${kind}')">确认扣减</button>
    `,
  });
  appendServerUsersToSelect('bdm_member', u => `${u.nickname}（#${String(u.memberNo || 0).padStart(7, '0')}·${u.phone || ''}·线上·${label} ${kind === 'monthly' ? (u.monthlyTickets || 0) : (kind === 'champion' ? (u.championCards || 0) : (u.tickets || 0))} 张）`);
  enableSelectSearch('bdm_member', 'bdm_search');
}

async function batchDeductTicketFromForm(kind) {
  kind = kind === 'monthly' ? 'monthly' : (kind === 'champion' ? 'champion' : 'ticket');
  const label = kind === 'monthly' ? '月票' : (kind === 'champion' ? '冠军卡' : '门票');
  const raw = document.getElementById('bdm_member').value;
  const count = parseInt(document.getElementById('bdm_count').value) || 0;
  if (!raw) { showToast('请选择会员', 'error'); return; }
  if (count <= 0) { showToast(`请输入有效${label}数量`, 'error'); return; }
  const note = document.getElementById('bdm_note').value.trim();
  if (raw.startsWith('srv_')) {
    const payload = { userId: raw.slice(4), count, note, kind };
    if (kind === 'ticket') payload.storeId = readStoreSelect('bdm_store'); // 仅扣所选门店的门店门票
    try {
      const data = await adminApi('/api/admin/deduct-ticket', {
        method: 'POST', body: JSON.stringify(payload),
      });
      closeModal();
      showToast(`${label}扣减成功：-${data.deducted} 张`, 'success');
      renderMemberManagement(document.getElementById('headerActions'), document.getElementById('mainBody'));
    } catch (e) { showToast(e.message, 'error'); }
    return;
  }
  // 本地会员：复用现有 deductTicketFromForm（已含票面不足截断 / 流水 / 日志，支持 champion）
  deductTicketFromForm(raw, kind);
}

function showIssueChampionCardModal(memberId) {
  const member = memberId ? Store.getMember(memberId) : null;
  const members = Store.getMembers();
  const memberOptions = members.map(m =>
    `<option value="${m.id}" ${m.id === (member ? member.id : '') ? 'selected' : ''}>${escapeHtml(m.name)}（${escapeHtml(m.phone || '无电话')}·冠军卡 ${m.championCards || 0} 张）</option>`
  ).join('');
  showModal({
    title: '发放冠军卡',
    body: `
      <div class="form-row">
        <div class="form-group">
          <label class="form-label">搜索用户（编号 / 手机号 / 昵称）</label>
          <input class="input" id="ccm_search" placeholder="输入关键词快速定位">
        </div>
      </div>
      <div class="form-row">
        <div class="form-group">
          <label class="form-label">选择会员</label>
          <select id="ccm_member">${memberOptions}</select>
        </div>
        <div class="form-group">
          <label class="form-label">冠军卡数量</label>
          <input class="input" type="number" id="ccm_count" value="1" min="1">
        </div>
      </div>
      <div class="form-row">
        <div class="form-group" style="flex: 1;">
          <label class="form-label">备注 (选填)</label>
          <input class="input" id="ccm_note" placeholder="例如: 补偿性发放">
        </div>
      </div>
      <div class="bulk-hint" style="margin-top: 8px;">🏆 日常赛冠军会自动获得 1 张冠军卡；冠军赛报名需消耗 <b>报名门票 + 1 张冠军卡</b>。</div>
    `,
    footer: `
      <button class="btn" onclick="closeModal()">取消</button>
      <button class="btn btn-primary" onclick="issueChampionCardFromForm()">确认发放</button>
    `,
  });
  appendServerUsersToSelect('ccm_member', u => `${u.nickname}（#${String(u.memberNo || 0).padStart(7, '0')}·${u.phone || ''}·线上·冠军卡 ${u.championCards || 0} 张）`);
  enableSelectSearch('ccm_member', 'ccm_search');
}
function issueChampionCardFromForm() {
  const raw = document.getElementById('ccm_member').value;
  const count = parseInt(document.getElementById('ccm_count').value) || 0;
  if (!raw) { showToast('请选择会员', 'error'); return; }
  if (count <= 0) { showToast('请输入有效冠军卡数量', 'error'); return; }
  const note = document.getElementById('ccm_note').value.trim();
  if (raw.startsWith('srv_')) {
    adminApi('/api/admin/issue-ticket', { method: 'POST', body: JSON.stringify({ userId: raw.slice(4), count, note, kind: 'champion' }) })
      .then(() => {
        closeModal();
        showToast(`冠军卡发放成功：+${count} 张`, 'success');
        renderMemberManagement(document.getElementById('headerActions'), document.getElementById('mainBody'));
      })
      .catch(e => showToast(e.message, 'error'));
    return;
  }
  Store.issueChampionCard(raw, count, note);
  Store.broadcastMembers();
  const memberName = (Store.getMember(raw) || {}).name || '';
  logLocalOp('issue_champion_card', `给本地会员送冠军卡 ${count} 张${note ? '（' + note + '）' : ''}`, memberName);
  closeModal();
  showToast(`冠军卡发放成功：+${count} 张`, 'success');
  renderMemberManagement(document.getElementById('headerActions'), document.getElementById('mainBody'));
}

// 本地会员手动扣减门票/月票/冠军卡（数量自定义 + 备注；写入会员流水作为用户日志）
function showLocalDeductTicketModal(memberId, kind) {
  kind = kind === 'monthly' ? 'monthly' : (kind === 'champion' ? 'champion' : 'ticket');
  const member = Store.getMembers().find(m => m.id === memberId);
  if (!member) return;
  const label = kind === 'monthly' ? '月票' : (kind === 'champion' ? '冠军卡' : '门票');
  const cur = kind === 'monthly' ? (member.monthlyTickets || 0) : (kind === 'champion' ? (member.championCards || 0) : (member.tickets || 0));
  showModal({
    title: `扣减${label} - ${member.name}`,
    body: `
      <div class="form-row">
        <div class="form-group">
          <label class="form-label">会员</label>
          <div style="padding: 8px 0;">${escapeHtml(member.name)} (<strong style="color: var(--color-gold);">${cur}</strong> 张${label})</div>
        </div>
        <div class="form-group">
          <label class="form-label">扣减数量</label>
          <input class="input" type="number" id="lm_dm_count" value="1" min="1" max="${cur}">
        </div>
      </div>
      <div class="form-row">
        <div class="form-group" style="flex: 1;">
          <label class="form-label">备注 (选填)</label>
          <input class="input" id="lm_dm_note" placeholder="例如: 违规扣除 / 赛事调整">
        </div>
      </div>
      <div class="bulk-hint" style="margin-top: 8px;">扣减将记录到该会员流水；票面不足时自动扣至 0。</div>
      ${kind === 'ticket' ? storeSelectHtml('lm_dm_store', { label: '扣减门店', tip: '仅扣减所选门店的门店门票（月票 / 冠军卡为全平台通用）' }) : ''}
    `,
    footer: `
      <button class="btn" onclick="closeModal()">取消</button>
      <button class="btn btn-warning" onclick="deductTicketFromForm('${memberId}', '${kind}')">确认扣减</button>
    `,
  });
}

function deductTicketFromForm(memberId, kind) {
  kind = kind === 'monthly' ? 'monthly' : (kind === 'champion' ? 'champion' : 'ticket');
  const label = kind === 'monthly' ? '月票' : (kind === 'champion' ? '冠军卡' : '门票');
  const count = parseInt(document.getElementById('lm_dm_count').value) || 0;
  if (count <= 0) { showToast('请输入有效扣减数量', 'error'); return; }
  const note = document.getElementById('lm_dm_note').value.trim();
  const member = Store.getMembers().find(m => m.id === memberId);
  if (!member) return showToast('会员不存在', 'error');
  const cur = kind === 'monthly' ? (member.monthlyTickets || 0) : (kind === 'champion' ? (member.championCards || 0) : (member.tickets || 0));
  const deduct = Math.min(count, cur);
  const storeId = kind === 'ticket' ? readStoreSelect('lm_dm_store') : '';
  const storeTag = (kind === 'ticket' && storeId && (__storeList.length > 1)) ? `（门店：${storeNameOf(storeId) || '本店'}）` : '';
  const desc = (note ? note + ' · ' : '') + `管理员扣减 ${deduct} 张${label}${storeTag}${count > cur ? '（票面不足，已扣至 0）' : ''}`;
  if (kind === 'monthly') Store.deductMonthlyTicket(memberId, deduct, desc);
  else if (kind === 'champion') Store.deductChampionCard(memberId, deduct, desc);
  else Store.deductTicket(memberId, deduct, desc);
  Store.broadcastMembers();
  logLocalOp(kind === 'monthly' ? 'deduct_monthly_ticket' : (kind === 'champion' ? 'deduct_champion_card' : 'deduct_ticket'),
    `${desc}${note ? '（备注：' + note + '）' : ''}`, member.name);
  closeModal();
  showToast(`${label}扣减成功：-${deduct} 张`, 'success');
  renderMemberManagement(document.getElementById('headerActions'), document.getElementById('mainBody'));
}

// 批量扣减余额（顶部按钮触发）：先选会员再扣减（本地会员 + 线上注册用户，门店选择一致）
function showBatchDeductBalanceModal() {
  const members = Store.getMembers();
  const memberOptions = members.map(m =>
    `<option value="${m.id}">${escapeHtml(m.name)}（${escapeHtml(m.phone || '无电话')}·余额 ¥${m.balance || 0}）</option>`
  ).join('');
  showModal({
    title: '扣减余额',
    body: `
      <div class="form-row">
        <div class="form-group">
          <label class="form-label">搜索用户（编号 / 手机号 / 昵称）</label>
          <input class="input" id="bdb_search" placeholder="输入关键词快速定位">
        </div>
      </div>
      <div class="form-row">
        <div class="form-group">
          <label class="form-label">选择会员</label>
          <select id="bdb_member">${memberOptions}</select>
        </div>
        <div class="form-group">
          <label class="form-label">扣减金额 (¥)</label>
          <input class="input" type="number" id="bdb_amount" value="10" min="1" style="font-size: 18px;">
        </div>
      </div>
      <div class="form-row">
        <div class="form-group" style="flex: 1;">
          <label class="form-label">备注 (选填)</label>
          <input class="input" id="bdb_note" placeholder="例如: 线下消费 / 赛事结算扣减">
        </div>
      </div>
      ${storeSelectHtml('bdb_store', { label: '扣减门店', tip: '门店余额按门店独立核算；本地会员余额为本机全局，此处仅用于流水记录标注' })}
      <div class="bulk-hint" style="margin-top: 8px;">扣减会记录到该会员流水与后台操作日志；余额不足时自动扣至 0。</div>
    `,
    footer: `
      <button class="btn" onclick="closeModal()">取消</button>
      <button class="btn btn-warning" onclick="batchDeductBalanceFromForm()">确认扣减</button>
    `,
  });
  appendServerUsersToSelect('bdb_member', u => `${u.nickname}（#${String(u.memberNo || 0).padStart(7, '0')}·${u.phone || ''}·线上·余额 ¥${u.balance || 0}）`);
  enableSelectSearch('bdb_member', 'bdb_search');
}

async function batchDeductBalanceFromForm() {
  const raw = document.getElementById('bdb_member').value;
  const amount = parseInt(document.getElementById('bdb_amount').value) || 0;
  if (!raw) { showToast('请选择会员', 'error'); return; }
  if (amount <= 0) { showToast('请输入有效扣减金额', 'error'); return; }
  const note = document.getElementById('bdb_note').value.trim();
  const storeId = readStoreSelect('bdb_store');
  if (raw.startsWith('srv_')) {
    try {
      const data = await adminApi('/api/admin/deduct-balance', {
        method: 'POST', body: JSON.stringify({ userId: raw.slice(4), amount, note, storeId }),
      });
      closeModal();
      showToast(`余额扣减成功：-¥${data.deducted}`, 'success');
      renderMemberManagement(document.getElementById('headerActions'), document.getElementById('mainBody'));
    } catch (e) { showToast(e.message, 'error'); }
    return;
  }
  const member = Store.getMembers().find(m => m.id === raw);
  if (!member) return showToast('会员不存在', 'error');
  const deduct = Math.min(amount, member.balance || 0);
  const storeTag = (storeId && (__storeList.length > 1)) ? `（门店：${storeNameOf(storeId) || '本店'}）` : '';
  const desc = (note ? note + ' · ' : '') + `管理员扣减余额 ¥${deduct}${storeTag}${amount > (member.balance || 0) ? '（余额不足，已扣至 0）' : ''}`;
  Store.deductBalance(raw, amount, desc);
  Store.broadcastMembers();
  const memberName = member.name || '';
  logLocalOp('deduct_balance', `给本地会员扣减余额 ¥${deduct}${storeTag}${note ? '（' + note + '）' : ''}`, memberName);
  closeModal();
  showToast(`余额扣减成功：-¥${deduct}`, 'success');
  renderMemberManagement(document.getElementById('headerActions'), document.getElementById('mainBody'));
}

// 本地会员手动扣减余额（单人操作弹窗，含门店选择以与充值 / 发门票一致）
function showLocalDeductBalanceModal(memberId) {
  const member = Store.getMembers().find(m => m.id === memberId);
  if (!member) return;
  showModal({
    title: `扣减余额 - ${member.name}`,
    body: `
      <div class="form-row">
        <div class="form-group">
          <label class="form-label">会员</label>
          <div style="padding: 8px 0;">${escapeHtml(member.name)} (<strong style="color: var(--color-gold);">¥${member.balance || 0}</strong> 余额)</div>
        </div>
        <div class="form-group">
          <label class="form-label">扣减金额 (¥)</label>
          <input class="input" type="number" id="lm_db_amount" value="10" min="1" style="font-size: 18px;">
        </div>
      </div>
      <div class="form-row">
        <div class="form-group" style="flex: 1;">
          <label class="form-label">备注 (选填)</label>
          <input class="input" id="lm_db_note" placeholder="例如: 线下消费 / 赛事结算扣减">
        </div>
      </div>
      ${storeSelectHtml('lm_db_store', { label: '扣减门店', tip: '本地会员余额为本机全局，此处仅用于流水记录标注' })}
      <div class="bulk-hint" style="margin-top: 8px;">扣减会记录到该会员流水；余额不足时自动扣至 0。</div>
    `,
    footer: `
      <button class="btn" onclick="closeModal()">取消</button>
      <button class="btn btn-warning" onclick="localDeductBalanceFromForm('${memberId}')">确认扣减</button>
    `,
  });
}

function localDeductBalanceFromForm(memberId) {
  const member = Store.getMembers().find(m => m.id === memberId);
  if (!member) return showToast('会员不存在', 'error');
  const amount = parseInt(document.getElementById('lm_db_amount').value) || 0;
  if (amount <= 0) { showToast('请输入有效扣减金额', 'error'); return; }
  const note = document.getElementById('lm_db_note').value.trim();
  const storeId = readStoreSelect('lm_db_store');
  const deduct = Math.min(amount, member.balance || 0);
  const storeTag = (storeId && (__storeList.length > 1)) ? `（门店：${storeNameOf(storeId) || '本店'}）` : '';
  const desc = (note ? note + ' · ' : '') + `管理员扣减余额 ¥${deduct}${storeTag}${amount > (member.balance || 0) ? '（余额不足，已扣至 0）' : ''}`;
  Store.deductBalance(memberId, amount, desc);
  Store.broadcastMembers();
  logLocalOp('deduct_balance', `给本地会员扣减余额 ¥${deduct}${storeTag}${note ? '（' + note + '）' : ''}`, member.name);
  closeModal();
  showToast(`余额扣减成功：-¥${deduct}`, 'success');
  renderMemberManagement(document.getElementById('headerActions'), document.getElementById('mainBody'));
}

// 邀请赛邀请函（发放 / 撤回，本地会员 + 线上注册用户通用） =======
function invitationalTournamentOptions(selectedTid) {
  const list = (Store.getAllTournaments() || []).filter(t => t.type === 'invitational' && t.status !== 'finished');
  if (!list.length) return '<option value="">（暂无未结束的邀请赛，请先在「新建比赛」中选择 📩 邀请赛类型）</option>';
  return '<option value="">选择邀请赛…</option>' + list.map(t =>
    `<option value="${t.id}"${selectedTid === t.id ? ' selected' : ''}>${escapeHtml(t.name)}（${STAT_STATUS_LABEL[t.status] || t.status} · 报名 ${(t.players || []).length} 人）</option>`
  ).join('');
}
let __inviteBatchMode = false;
function showInvitationIssueModal(memberRaw, batchMode) {
  __inviteBatchMode = !!batchMode;
  const members = Store.getMembers();
  const memberOptions = members.map(m =>
    `<option value="${m.id}" ${m.id === memberRaw ? 'selected' : ''}>${escapeHtml(m.name)}（${escapeHtml(m.phone || '无电话')}）</option>`
  ).join('');
  showModal({
    title: '发放邀请函',
    size: 'lg',
    body: `
      <div class="form-row">
        <div class="form-group">
          <label class="form-label">发放方式</label>
          <div class="tx-seg">
            <button class="seg-btn ${__inviteBatchMode ? '' : 'active'}" data-invite-mode-btn="single" onclick="setInviteMode(false)">单个会员</button>
            <button class="seg-btn ${__inviteBatchMode ? 'active' : ''}" data-invite-mode-btn="batch" onclick="setInviteMode(true)">批量多选</button>
          </div>
        </div>
      </div>
      <div id="inv_single_wrap" style="${__inviteBatchMode ? 'display:none' : ''}">
        <div class="form-row">
          <div class="form-group">
            <label class="form-label">搜索用户（编号 / 手机号 / 昵称）</label>
            <input class="input" id="inv_search" placeholder="输入关键词快速定位">
          </div>
        </div>
        <div class="form-row">
          <div class="form-group">
            <label class="form-label">选择会员</label>
            <select id="inv_member">${memberOptions}</select>
          </div>
        </div>
      </div>
      <div id="inv_batch_wrap" style="${__inviteBatchMode ? '' : 'display:none'}">
        <div class="form-row" style="align-items:center;">
          <div class="form-group" style="flex:1;">
            <input class="input" id="inv_batch_search" placeholder="搜索会员（编号 / 手机号 / 昵称 / 账号名）" oninput="applyInvBatchFilter()">
          </div>
          <button class="btn btn-sm" onclick="invBatchSelectAll(true)">全选</button>
          <button class="btn btn-sm" onclick="invBatchSelectAll(false)">清空</button>
          <span id="inv_batch_count" style="font-size:13px;color:var(--color-text-dim);white-space:nowrap;"></span>
        </div>
        <div id="inv_batch_list" class="chk-list" style="max-height:300px;overflow:auto;border:1px solid var(--color-border);border-radius:10px;padding:6px;"></div>
      </div>
      <div class="form-row">
        <div class="form-group" style="flex:1;">
          <label class="form-label">邀请赛（每场仅可发放 1 张未使用邀请函）</label>
          <select id="inv_tournament" onchange="toggleInvitationNote()">${invitationalTournamentOptions()}</select>
        </div>
      </div>
      <div class="form-row" id="inv_noteRow" style="display:none;">
        <div class="form-group" style="flex: 1;">
          <label class="form-label">备注 (选填)</label>
          <input class="input" id="inv_note" placeholder="例如: 特邀嘉宾 / 商务合作">
        </div>
      </div>
      <div class="bulk-hint" style="margin-top: 8px;">📩 邀请赛报名：先验证邀请函，再按该赛事「报名所需门票」扣门票（设为 0 则只验证邀请函、不扣门票）。选手在手机端「个人账号 → 邀请函」可查看邀请码。批量模式下，已持有本场未使用邀请函的会员将自动跳过。</div>
    `,
    footer: `
      <button class="btn" onclick="closeModal()">取消</button>
      <button class="btn btn-gold" onclick="issueInvitationFromForm()">确认发放</button>
    `,
  });
  appendServerUsersToSelect('inv_member', u => `${u.nickname}（#${String(u.memberNo || 0).padStart(7, '0')}·${u.phone || ''}·线上）`);
  enableSelectSearch('inv_member', 'inv_search');
  if (__inviteBatchMode) loadInvBatchItems();
}
function setInviteMode(batch) {
  __inviteBatchMode = batch;
  const sw = document.getElementById('inv_single_wrap');
  const bw = document.getElementById('inv_batch_wrap');
  if (sw) sw.style.display = batch ? 'none' : '';
  if (bw) bw.style.display = batch ? '' : 'none';
  document.querySelectorAll('[data-invite-mode-btn]').forEach(b =>
    b.classList.toggle('active', b.getAttribute('data-invite-mode-btn') === (batch ? 'batch' : 'single')));
  if (batch) loadInvBatchItems();
}
function loadInvBatchItems() {
  const build = () => {
    const items = [];
    (Store.getMembers() || []).forEach(m => items.push({ raw: m.id, label: `${m.nickname || m.name}（${m.phone || '无电话'}）`, sub: m.username ? ('@' + m.username) : '' }));
    (window.__serverUsers || []).forEach(u => items.push({ raw: 'srv_' + u.id, label: `${u.nickname || u.username || '线上用户'}（#${String(u.memberNo || 0).padStart(7, '0')}·${u.phone || ''}·线上）`, sub: u.username ? ('@' + u.username) : '' }));
    return items;
  };
  window.__invBatchItems = build();
  applyInvBatchFilter();
  fetchServerUsers().then(users => {
    window.__serverUsers = users;
    window.__invBatchItems = build();
    applyInvBatchFilter();
  }).catch(() => {});
}
function applyInvBatchFilter() {
  const box = document.getElementById('inv_batch_list');
  if (!box) return;
  const items = window.__invBatchItems || [];
  const kw = ((document.getElementById('inv_batch_search') || {}).value || '').trim().toLowerCase();
  const filtered = kw ? items.filter(it => (it.label + ' ' + it.sub).toLowerCase().includes(kw)) : items;
  if (!filtered.length) {
    box.innerHTML = '<div style="padding:14px;color:var(--color-text-dim);text-align:center;">无匹配会员</div>';
    updateInvBatchCount();
    return;
  }
  box.innerHTML = filtered.map(it =>
    `<label class="chk-row"><input type="checkbox" class="inv-batch-chk" value="${escapeHtml(it.raw)}"><span>${escapeHtml(it.label)}</span></label>`
  ).join('');
  updateInvBatchCount();
}
function invBatchSelectAll(state) {
  document.querySelectorAll('#inv_batch_list .inv-batch-chk').forEach(c => { c.checked = state; });
  updateInvBatchCount();
}
function updateInvBatchCount() {
  const el = document.getElementById('inv_batch_count');
  if (el) el.textContent = `已选 ${document.querySelectorAll('#inv_batch_list .inv-batch-chk:checked').length} 人`;
}
function toggleInvitationNote() {
  const sel = document.getElementById('inv_tournament');
  const row = document.getElementById('inv_noteRow');
  if (row) row.style.display = (sel && sel.value) ? '' : 'none';
}
async function issueInvitationFromForm() {
  const tid = document.getElementById('inv_tournament').value;
  const note = (document.getElementById('inv_note') || {}).value || '';
  if (!tid) return showToast('请选择邀请赛', 'error');
  const t = Store.getTournament(tid);
  if (__inviteBatchMode) {
    const checked = [...document.querySelectorAll('#inv_batch_list .inv-batch-chk:checked')];
    if (!checked.length) return showToast('请至少勾选一名会员', 'error');
    const raws = checked.map(c => c.value);
    showToast(`批量发放中（${raws.length} 人）…`, 'info');
    let ok = 0, skip = 0; const errSet = new Set();
    for (const raw of raws) {
      try {
        if (raw.startsWith('srv_')) {
          await adminApi('/api/admin/invitation-issue', { method: 'POST', body: JSON.stringify({ userId: raw.slice(4), tournamentId: tid, tname: t ? t.name : '', note }) });
        } else {
          const r = Store.issueInvitation(raw, tid, { note });
          if (r.error) { skip++; errSet.add(r.error); continue; }
        }
        ok++;
      } catch (e) {
        skip++; errSet.add((e && e.message) || '失败');
      }
    }
    closeModal();
    renderMemberManagement(document.getElementById('headerActions'), document.getElementById('mainBody'));
    const dupHint = errSet.size ? `；跳过 ${skip} 人（${[...errSet].slice(0, 2).join(' / ')}）` : '';
    showToast(`成功发放 ${ok} 张邀请函${dupHint}`, ok ? 'success' : 'error');
    return;
  }
  const raw = document.getElementById('inv_member').value;
  if (!raw) return showToast('请选择会员', 'error');
  if (raw.startsWith('srv_')) {
    adminApi('/api/admin/invitation-issue', { method: 'POST', body: JSON.stringify({ userId: raw.slice(4), tournamentId: tid, tname: t ? t.name : '', note }) })
      .then(() => {
        closeModal();
        showToast(`邀请函发放成功（${escapeHtml(t ? t.name : '')}）`, 'success');
        renderMemberManagement(document.getElementById('headerActions'), document.getElementById('mainBody'));
      })
      .catch(e => showToast(e.message, 'error'));
    return;
  }
  const member = Store.getMember(raw);
  if (!member) return showToast('会员不存在', 'error');
  const result = Store.issueInvitation(raw, tid, { note });
  if (result.error) return showToast(result.error, 'error');
  Store.broadcastMembers();
  logLocalOp('invitation_issue', `给本地会员「${member.nickname || member.name}」发放邀请函「${result.invitation.tname}」（邀请码 ${result.invitation.code}）`, member.name);
  closeModal();
  showToast('邀请函发放成功', 'success');
  renderMemberManagement(document.getElementById('headerActions'), document.getElementById('mainBody'));
}

// 邀请函管理：列出某用户（本地 / 线上）的全部邀请函并可撤回未使用项
function showInvitationManageModal(memberRaw) {
  const isSrv = String(memberRaw || '').startsWith('srv_');
  const list = isSrv
    ? ((window.__serverUsers || []).find(u => u.id === memberRaw.slice(4)) || {}).invitations || []
    : Store.getInvitations(memberRaw);
  const displayName = isSrv
    ? ((window.__serverUsers || []).find(u => u.id === memberRaw.slice(4)) || {}).nickname || ''
    : (Store.getMember(memberRaw) || {}).nickname || (Store.getMember(memberRaw) || {}).name || '';
  const rows = (Array.isArray(list) ? list : []).map(inv => `
    <tr>
      <td><code style="font-size:12px;">${escapeHtml(inv.code || '-')}</code></td>
      <td>${escapeHtml(inv.tname || '-')}</td>
      <td>${inv.used
        ? `<span class="badge badge-finished" title="已用于本场报名">已使用</span>`
        : `<span class="badge badge-running">未使用</span>`}</td>
      <td style="color:var(--color-text-dim);font-size:12px;">${inv.used ? (new Date(inv.usedAt).toLocaleString('zh-CN')) : (new Date(inv.issuedAt).toLocaleString('zh-CN'))}</td>
      <td style="color:var(--color-text-dim);max-width:180px;">${escapeHtml(inv.note || '-')}</td>
      <td>${inv.used
        ? '<span style="color:var(--color-text-dim);font-size:12px;">—</span>'
        : `<button class="btn btn-sm btn-warning" onclick="revokeInvitationFromModal('${memberRaw}','${inv.id}')">撤回</button>`}</td>
    </tr>`).join('');
  showModal({
    title: `邀请函管理 - ${escapeHtml(displayName || memberRaw)}`,
    body: `
      <div class="table-scroll"><table class="data-table">
        <thead><tr><th>邀请码</th><th>邀请赛</th><th>状态</th><th>时间</th><th>备注</th><th style="text-align:right;">操作</th></tr></thead>
        <tbody>${rows || '<tr><td colspan="6" style="text-align:center;color:var(--color-text-dim);">暂无邀请函</td></tr>'}</tbody>
      </table></div>
      <div class="bulk-hint" style="margin-top:8px;">邀请函由管理员手动发放；邀请赛报名成功后将自动作废对应邀请函。</div>
    `,
    footer: '<button class="btn" onclick="closeModal()">关闭</button>',
  });
}
function revokeInvitationFromModal(memberRaw, invitationId) {
  const ok = confirm('确认撤回该邀请函？撤回后不可恢复。');
  if (!ok) return;
  if (String(memberRaw).startsWith('srv_')) {
    adminApi('/api/admin/invitation-revoke', { method: 'POST', body: JSON.stringify({ userId: memberRaw.slice(4), invitationId }) })
      .then(() => { closeModal(); showToast('已撤回邀请函', 'success'); renderMemberManagement(document.getElementById('headerActions'), document.getElementById('mainBody')); })
      .catch(e => showToast(e.message, 'error'));
    return;
  }
  const member = Store.getMember(memberRaw);
  const res = Store.revokeInvitation(memberRaw, invitationId);
  if (res.error) return showToast(res.error, 'error');
  Store.broadcastMembers();
  logLocalOp('invitation_revoke', `撤回本地会员「${member ? (member.nickname || member.name) : memberRaw}」的邀请函（${invitationId}）`, member ? member.name : memberRaw);
  closeModal();
  showToast('已撤回邀请函', 'success');
  renderMemberManagement(document.getElementById('headerActions'), document.getElementById('mainBody'));
}

// 向选择下拉框追加线上注册用户选项
function appendServerUsersToSelect(selectId, labelFn) {
  fetchServerUsers().then(users => {
    const sel = document.getElementById(selectId);
    if (!sel || !users.length) return;
    window.__serverUsers = users;
    const group = document.createElement('optgroup');
    group.label = '线上注册用户';
    users.forEach(u => {
      const opt = document.createElement('option');
      opt.value = 'srv_' + u.id;
      opt.textContent = labelFn(u);
      group.appendChild(opt);
    });
    sel.appendChild(group);
  }).catch(() => {});
}

// 会员流水弹窗
function showMemberTransactions(mid) {
  const m = Store.getMember(mid);
  if (!m) return;
  const txs = Store.getMemberTransactions(mid, 200);
  let rowsHtml = '';
  if (txs.length === 0) {
    rowsHtml = '<tr><td colspan="6" style="text-align:center; color:var(--color-text-dim);">暂无流水记录</td></tr>';
  } else {
    for (const tx of txs) {
      rowsHtml += `
        <tr>
          <td style="color: var(--color-text-dim);white-space:nowrap;">${fmtDateTime(tx.createdAt)}</td>
          <td><span class="badge badge-pending">${txTypeMap[tx.type] || tx.type}</span></td>
          <td style="font-size:12px;">${escapeHtml(tx.operator || '系统')}</td>
          <td style="text-align:right;">${txAssetCell(tx)}</td>
          <td style="text-align:right;">${txMoneyCell(tx.amount || 0)}</td>
          <td style="color: var(--color-text-dim);">${escapeHtml(tx.desc || '')}</td>
        </tr>`;
    }
  }
  showModal({
    size: 'lg',
    title: `流水记录 - ${m.name}`,
    body: `
      <div class="tx-member-summary">
        <span>余额: <strong style="color: var(--color-gold);">¥${fmtMoney(m.balance || 0)}</strong></span>
        <span>门票: <strong>${m.tickets || 0} 张</strong></span>
        <span>月票: <strong>${m.monthlyTickets || 0} 张</strong></span>
        <span>冠军卡: <strong>${m.championCards || 0} 张</strong></span>
        <span>积分: <strong>${m.points || 0}</strong></span>
        <span>累计充值: <strong style="color: var(--color-green);">¥${fmtMoney(m.totalRecharge || 0)}</strong></span>
        ${isSuperAdminMe() ? `<button class="btn btn-sm btn-gold" onclick="exportLocalMemberTransactionsCSV('${mid}')">&#128196; 导出该会员流水</button>` : ''}
      </div>
      <div class="tx-detail-scroll">
      <table class="data-table tx-detail-table">
        <thead><tr><th>时间</th><th>类型</th><th>操作人</th><th class="ta-right">资产变动</th><th class="ta-right">余额变动</th><th>说明</th></tr></thead>
        <tbody>${rowsHtml}</tbody>
      </table>
      </div>
    `,
    footer: `<button class="btn" onclick="closeModal()">关闭</button>`,
  });
}

// 导出本地会员流水 CSV（仅超级管理员）
function exportLocalMemberTransactionsCSV(mid) {
  if (!isSuperAdminMe()) { showToast('仅超级管理员可导出流水', 'warning'); return; }
  const m = Store.getMember(mid);
  if (!m) return showToast('会员不存在', 'error');
  const txs = Store.getMemberTransactions(mid, 200);
  const esc = (v) => { const z = v === null || v === undefined ? '' : String(v); return /[",\n]/.test(z) ? '"' + z.replace(/"/g, '""') + '"' : z; };
  const rows = [['时间', '会员', '类型', '操作人', '门票(张)', '月票', '冠军卡', '积分', '金额(¥)', '说明']];
  for (const tx of txs) {
    const sp = txAssetSplit(tx);
    rows.push([fmtDateTime(tx.createdAt), m.name, txTypeMap[tx.type] || tx.type, tx.operator || '系统', sp[0] || '', sp[1] || '', sp[2] || '', sp[3] || '', (tx.amount || 0) !== 0 ? tx.amount : '', tx.desc || '']);
  }
  const csv = rows.map(r => r.map(esc).join(',')).join('\r\n');
  const blob = new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `流水报表_${m.name}_${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(url);
  showToast('流水报表已导出', 'success');
}

// 编辑注册用户资料（与本地会员「编辑」能力对齐；仅超级管理员）
function showEditUserModal(userId) {
  const users = window.__serverUsers || [];
  const u = users.find(x => x.id === userId);
  if (!u) return;
  showModal({
    title: `编辑用户 - ${u.nickname}`,
    body: `
      <div class="form-group">
        <label class="form-label">昵称</label>
        <input class="input" id="eu_name" value="${escapeAttr(u.nickname)}" maxlength="20">
      </div>
      <div class="form-group">
        <label class="form-label">手机号</label>
        <input class="input" id="eu_phone" value="${escapeAttr(u.phone || '')}" maxlength="20">
      </div>
      <div class="form-group">
        <label class="form-label" style="display:flex;align-items:center;justify-content:space-between;">
          <span>邮箱</span>
          <span style="font-size:11px;font-weight:normal;color:var(--color-text-dim);">留空 = 解绑</span>
        </label>
        <input class="input" id="eu_email" type="email" value="${escapeAttr(u.email || '')}" placeholder="例如 user@qq.com" autocomplete="off">
        <div style="font-size:11px;color:var(--color-text-dim);margin-top:4px;">${u.emailVerified ? '<span style="color:#2ecc71;">✓ 已验证</span>' : (u.email ? '<span style="color:#e67e22;">未验证</span>' : '尚未绑定')}</div>
      </div>
      <div class="form-group">
        <label class="form-label">账号名（注册后不可修改）</label>
        <input class="input" value="${escapeAttr(u.username || '')}" disabled style="opacity:.75;">
        <div style="font-size:11px;color:var(--color-text-dim);margin-top:4px;">编号 #${String(u.memberNo || 0).padStart(7, '0')} · 注册时间 ${u.createdAt ? new Date(u.createdAt).toLocaleString('zh-CN') : '-'}</div>
      </div>`,
    footer: `
      <button class="btn" onclick="closeModal()">取消</button>
      <button class="btn btn-primary" onclick="submitEditUser('${u.id}')">保存</button>`,
  });
}
async function submitEditUser(userId) {
  if (!isSuperAdminMe()) { showToast('仅超级管理员可编辑用户资料', 'warning'); return; }
  const name = document.getElementById('eu_name').value.trim();
  const phone = document.getElementById('eu_phone').value.trim();
  const email = document.getElementById('eu_email').value.trim();
  if (!name) return showToast('昵称不能为空', 'error');
  try {
    await adminApi('/api/admin/update-user', { method: 'POST', body: JSON.stringify({ userId, name, phone, email }) });
    closeModal();
    showToast('用户资料已更新', 'success');
    loadServerUsersPanel();
  } catch (e) { showToast(e.message || '保存失败', 'error'); }
}

// 选手管理 =======
function renderPlayerManagement(headerActions, mainBody) {
  const t = Store.getActiveTournament();
  if (!t) {
    headerActions.innerHTML = '';
    mainBody.innerHTML = emptyTournamentHtml();
    return;
  }

  const isFinished = t.status === 'finished';
  headerActions.innerHTML = isFinished
    ? `<span class="badge badge-eliminated">&#128274; 比赛已结束 · 选手数据已锁定</span>`
    : `
    <button class="btn btn-primary" onclick="showSignupModal()">&#127881; 会员报名</button>
    <button class="btn" onclick="showAddPlayerModal()">+ 手动添加</button>
    <button class="btn" onclick="showBulkAddModal()">批量导入</button>
  `;

  const players = (t.players || []).slice().sort((a, b) => (a.tableNo - b.tableNo) || (a.seatNo - b.seatNo));
  const filtered = players.filter(p =>
    !playerSearchQuery || p.name.toLowerCase().includes(playerSearchQuery.toLowerCase())
  );

  let html = `
    <div class="player-toolbar">
      <div class="search-box">
        <span class="search-icon">&#128269;</span>
        <input class="input" id="playerSearchInput" placeholder="搜索选手..." value="${escapeAttr(playerSearchQuery)}">
      </div>
      <div style="display: flex; gap: 10px; align-items: center; flex-wrap: wrap;">
        <span style="color: var(--color-text-dim); font-size: 14px;">
          共 ${players.length} 人 | 在线 ${players.filter(p => p.status !== 'eliminated').length} 人
          | 每桌 ${t.tableSize || MAX_TABLE_SIZE_DEFAULT} 人
        </span>
        ${isFinished ? '' : `<button class="btn btn-sm" onclick="rebalanceTablesAction('${t.id}')">&#8635; 重新并桌</button>`}
      </div>
    </div>
    <div id="playerTableContainer"></div>
  `;

  mainBody.innerHTML = html;

  // 绑定搜索事件（不重建整个页面）
  const searchInput = document.getElementById('playerSearchInput');
  if (searchInput) {
    searchInput.addEventListener('input', function() {
      playerSearchQuery = this.value;
      renderPlayerTable(t, players, isFinished);
    });
  }

  renderPlayerTable(t, players, isFinished);
}

function renderPlayerTable(t, allPlayers, readonly) {
  const container = document.getElementById('playerTableContainer');
  if (!container) return;

  const filtered = allPlayers.filter(p =>
    !playerSearchQuery || p.name.toLowerCase().includes(playerSearchQuery.toLowerCase())
  );

  if (filtered.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <div class="icon">&#128100;</div>
        <div class="title">${allPlayers.length === 0 ? '暂无选手' : '未找到匹配选手'}</div>
        <div style="margin-bottom: 16px;">${allPlayers.length === 0 ? '添加选手或批量导入' : ''}</div>
      </div>`;
    return;
  }

  let html = '<div class="table-scroll"><table class="data-table"><thead><tr><th>桌号</th><th>座位</th><th>昵称</th><th>电话</th><th>筹码</th><th>状态</th><th>Rebuy</th><th>Addon</th>';
  // 赏金猎人赛：展示击杀列（谁击杀了几个）
  const isBounty = t.type === 'entertainment_bounty';
  const killCounts = isBounty ? Store.getKillCounts(t.id) : {};
  if (isBounty) html += '<th>击杀</th>';
  html += '<th class="ta-right">操作</th></tr></thead><tbody>';
  for (const p of filtered) {
    const statusClass = p.status === 'eliminated' ? 'badge-eliminated' : p.status === 'playing' ? 'badge-playing' : 'badge-registered';
    const statusText = { registered: '已登记', playing: '进行中', eliminated: '已淘汰' }[p.status] || p.status;
    // 报名支付方式徽章（邀请赛分两种：仅邀请函 / 邀请函+门票）
    const pm = p.paymentMethod;
    const invBadge = (extra) => `<span class="badge badge-gold" style="margin-left: 4px;" title="邀请赛报名：${extra}${p.inviteCode ? '（邀请码 ' + escapeHtml(p.inviteCode) + '）' : ''}">📩${p.inviteCode ? '·' + escapeHtml(p.inviteCode) : ''}</span>`;
    let paymentTag = '';
    if (pm === 'balance') {
      paymentTag = '<span class="badge badge-pending" style="margin-left: 4px;" title="余额报名">¥</span>';
    } else if (pm === 'ticket') {
      paymentTag = '<span class="badge badge-pending" style="margin-left: 4px;" title="门票报名">票</span>';
    } else if (pm === 'whitelist' || p.freeReason) {
      paymentTag = '<span class="badge badge-success" style="margin-left: 4px;" title="白名单免门票报名">免票' + (p.freeReason ? '·' + escapeHtml(p.freeReason) : '') + '</span>';
    } else if (pm === 'champion_card') {
      paymentTag = '<span class="badge badge-running" style="margin-left: 4px;" title="冠军赛报名：门票 + 冠军卡">🏆冠军</span>';
    } else if (pm === 'invitation_ticket') {
      paymentTag = invBadge('邀请函 + ' + (Number(p.entryTicketsPaid) || 0) + ' 张门票');
    } else if (pm === 'invitation') {
      paymentTag = invBadge('仅验证邀请函，不扣门票');
    }

    // 行操作收敛到 kebab 菜单，避免操作列拥挤
    const ppCell = readonly
      ? '<td style="color:var(--color-text-dim);font-size:12px;">比赛已结束，不可操作</td>'
      : (() => {
        const items = [
          { label: '换桌', onclick: `showMovePlayerModal('${t.id}','${p.id}')` },
          { label: '编辑', onclick: `showEditPlayerModal('${t.id}','${p.id}')` },
          p.status === 'eliminated'
            ? { label: '复活', cls: 'btn-success', onclick: `revivePlayerAction('${t.id}','${p.id}')` }
            : { label: '淘汰', cls: 'btn-danger', onclick: `eliminatePlayerAction('${t.id}','${p.id}')` },
        ];
        // 不满足条件时点击会提示具体原因，操作入口始终可见、可发现。
        items.push({ label: 'Rebuy', cls: 'btn-warning', onclick: `rebuyPlayerAction('${t.id}','${p.id}')` });
        items.push({ label: 'Addon', cls: 'btn-primary', onclick: `addonPlayerAction('${t.id}','${p.id}')` });
        items.push({ label: '改筹码', onclick: `showEditStackModal('${t.id}','${p.id}')` });
        items.push({ label: '退赛', cls: 'btn-danger', onclick: `confirmWithdrawPlayer('${t.id}','${p.id}')` });
        // 赏金猎人：标记击杀（淘汰该选手 + 记击杀）
        if (isBounty && p.status !== 'eliminated') {
          items.push({ label: '击杀标记…', cls: 'btn-danger', onclick: `showKillMarkModal('${t.id}','${p.id}')` });
        }
        return `<td class="ta-right">${rowMenuHtml('pp_' + t.id + '_' + p.id, items, p.name)}</td>`;
      })();

    // 击杀数（仅击杀者显示，被击杀者角标走大屏）
    const kCell = isBounty
      ? `<td>${(killCounts[p.id] || 0) > 0
          ? `<span class="kill-badge" title="已击杀 ${killCounts[p.id]} 名选手">${killCounts[p.id]}</span>`
          : `<span style="color:var(--color-text-dim);">0</span>`}</td>`
      : '';

    html += `
      <tr>
        <td><span class="table-badge">第${p.tableNo}桌</span></td>
        <td>${p.seatNo}号</td>
        <td><strong class="roster-name-link" title="点击查看选手档案 / 资产" onclick="openPlayerRosterProfile('${t.id}','${p.id}')">${escapeHtml(p.name)}</strong>${paymentTag}</td>
        <td>${escapeHtml(p.phone || '-')}</td>
        <td><strong style="color: var(--color-gold);">${p.stack.toLocaleString()}</strong></td>
        <td><span class="badge ${statusClass}">${statusText}</span></td>
        <td>${p.rebuyCount || 0}</td>
        <td>${p.addonCount || 0}</td>
        ${kCell}
        ${ppCell}
      </tr>`;
  }
  html += '</tbody></table></div>';
  container.innerHTML = html;
}

// 盲注结构 =======
function renderBlindStructure(headerActions, mainBody) {
  const t = Store.getActiveTournament();
  if (!t) {
    headerActions.innerHTML = '';
    mainBody.innerHTML = emptyTournamentHtml();
    return;
  }

  headerActions.innerHTML = `<button class="btn btn-primary" onclick="showEditBlindsModal()">编辑盲注</button>`;

  // 计算休息级别
  const breakLevels = [];
  if (t.breakInterval > 0) {
    for (let i = t.breakInterval; i < t.blindStructure.length; i += t.breakInterval) {
      breakLevels.push(i - 1); // 在第 i-1 级结束后休息
    }
  }

  let html = `
    <div class="control-panel">
      <div class="cp-header">
        <div>
          <div style="font-size: 18px; font-weight: 600;">${escapeHtml(t.blindStructureName || '自定义盲注结构')}</div>
          <div style="color: var(--color-text-dim); margin-top: 4px; font-size: 13px;">
            起始筹码: ${t.startingStack.toLocaleString()} | ${formatLevelDurations(t)}
            ${t.breakInterval > 0 ? ` | 每${t.breakInterval}级休息${t.breakDuration / 60}分钟` : ''}
          </div>
        </div>
      </div>
      <table class="data-table blind-structure-table">
        <thead>
          <tr><th>级别</th><th>小盲 (SB)</th><th>大盲 (BB)</th><th>前注 (Ante)</th><th>时长</th><th>休息</th><th>状态</th></tr>
        </thead>
        <tbody>
  `;

  for (let i = 0; i < t.blindStructure.length; i++) {
    const level = t.blindStructure[i];
    const isCurrent = i === t.currentLevel;
    const isPassed = i < t.currentLevel;
    const hasBreak = breakLevels.includes(i);
    // 娱乐赛级别名=玩法主题（如"蘑菇N"），此处与大屏/选手端一致统一显示为序号
    const isEnt = !!(t.type && t.type.startsWith('entertainment'));
    html += `
      <tr class="${isCurrent ? 'current-level' : ''}">
        <td>${isEnt ? (i + 1) : (level.name || 'Level ' + (i + 1))}</td>
        <td>${level.sb}</td>
        <td>${level.bb}</td>
        <td>${level.ante || 0}</td>
        <td>${Math.round(Store.getLevelDuration(t, i) / 60)}分</td>
        <td>${hasBreak ? '<span class="badge badge-pending">休息</span>' : ''}</td>
        <td>${isCurrent ? '<span class="badge badge-running">当前</span>' : isPassed ? '<span class="badge badge-finished">已过</span>' : ''}</td>
      </tr>`;
  }

  html += '</tbody></table></div>';
  mainBody.innerHTML = html;
}

// 按赛事实际奖励生成「奖励圈明细表」（唯一数据源：t 的 payoutPlaces/payoutTickets/payoutMonthlyTickets/payoutPoints/customRewards）
// 行数 = max(奖励圈人数, 各自定义奖励数组长度)；每格仅显示有效值，杜绝杜撰现金奖金
function rewardCircleTableHtml(t) {
  if (!t) return '<div class="bulk-hint" style="color:var(--color-text-dim);padding:10px 0;">暂无赛事</div>';
  const places = Math.max(0, parseInt(t.payoutPlaces, 10) || 0);
  const customArr = Array.isArray(t.customRewards) ? t.customRewards : [];
  let maxIdx = places;
  customArr.forEach(c => { const arr = Array.isArray(c.values) ? c.values : []; if (arr.length > maxIdx) maxIdx = arr.length; });
  if (maxIdx === 0) {
    // 自动奖励（进圈/奖励任一动态，或赏金快捷动态）：无人报名时奖励圈尚未生成，提示自动生成而非「未设置」
    if (t.placesAuto || t.rewardAuto || (t.type === 'entertainment_bounty' && t.dynamicRewards)) {
      return '<div class="bulk-hint" style="color:var(--color-gold);padding:10px 0;">⚡ 本场奖励圈随报名人数自动更新：报名后按人数生成进圈名次与奖励（门票/积分，动态不发放月票），无需手动设置</div>';
    }
    return '<div class="bulk-hint" style="color:var(--color-text-dim);padding:10px 0;">本场未设置奖励圈，无门票/月票/积分奖励；如需发放奖杯等，请在编辑比赛时添加「自定义奖励」</div>';
  }
  let html = '<div class="table-scroll"><table class="data-table"><thead><tr><th>名次</th><th>奖励门票</th><th>月票</th><th>奖励积分</th>';
  customArr.forEach(c => { html += `<th>${escapeHtml(c.name || '自定义奖励')}</th>`; });
  html += '</tr></thead><tbody>';
  for (let i = 1; i <= maxIdx; i++) {
    const rw = Store.computePlayerReward(t, i);
    const inPayout = places > 0 && i <= places;
    html += `<tr>
      <td style="text-align:center;font-weight:700;color:var(--color-gold);">第 ${i} 名${inPayout ? ' <span class="badge badge-running">进圈</span>' : ''}</td>
      <td>${rw.tickets > 0 ? '🎫 ' + rw.tickets : '—'}</td>
      <td>${rw.monthly > 0 ? '🗓 ' + rw.monthly : '—'}</td>
      <td>${rw.points > 0 ? '⭐ ' + rw.points : '—'}</td>`;
    for (const c of customArr) {
      const vals = Array.isArray(c.values) ? c.values : [];
      const v = i - 1 < vals.length ? (parseInt(vals[i - 1], 10) || 0) : 0;
      html += `<td>${v > 0 ? escapeHtml(c.name || '自定义奖励') + ' × ' + v : '—'}</td>`;
    }
    html += '</tr>';
  }
  html += '</tbody></table></div>';
  return html;
}

// 奖励圈分配（仅展示本场真实奖励，杜绝现金杜撰） =======
function renderPayouts(headerActions, mainBody) {
  const t = Store.getActiveTournament();
  if (!t) {
    headerActions.innerHTML = '';
    mainBody.innerHTML = emptyTournamentHtml();
    return;
  }

  headerActions.innerHTML = '';

  const stats = Store.getTournamentStats(t.id);

  let html = `
    <div class="control-panel">
      <div class="cp-header">
        <div>
          <div style="font-size: 17px; font-weight: 600;">${escapeHtml(t.name)} · 奖励圈分配</div>
          <div style="font-size: 12px; color: var(--color-text-dim); margin-top: 4px;">
            奖励结构与日赛/周赛/月赛/娱乐赛一致（奖励门票 / 月票 / 奖励积分 / 自定义奖励），各类型仅默认数量不同；
            本系统不发任何现金奖金。进圈按名次发放下方明细。
          </div>
        </div>
      </div>
    </div>

    <div class="stats-grid">
      ${statCard('参赛人数', stats.totalPlayers, 'blue')}
      ${statCard('剩余人数', stats.remainingPlayers, 'green')}
      ${statCard('报名需门票/人', entryTicketsOf(t) > 0 ? entryTicketsOf(t) : '免', '')}
      ${statCard('进圈人数', t.payoutPlaces || 0, 'gold')}
    </div>
    ${(t.placesAuto || t.rewardAuto || (t.type === 'entertainment_bounty' && t.dynamicRewards)) ? (() => {
      const minP = (t.rewardMinPlayers !== undefined && t.rewardMinPlayers !== null && t.rewardMinPlayers !== '')
        ? Math.max(1, parseInt(t.rewardMinPlayers, 10) || 20) : 20;
      const isTickets = t.rewardMinBasis === 'tickets';
      const pl = (t.players || []).length;
      const entryT = Math.max(1, parseInt(t.entryTickets, 10) || 1);
      const rebuyT = Math.max(1, parseInt(t.rebuyTickets, 10) || 1);
      const addonT = Math.max(1, parseInt(t.addonTickets, 10) || 1);
      const rebuyN = (t.players || []).reduce((s, p) => s + (p.rebuyCount || 0), 0);
      const addonN = (t.players || []).reduce((s, p) => s + (p.addonCount || 0), 0);
      const trigVal = isTickets ? (pl * entryT + rebuyN * rebuyT + addonN * addonT) : pl;
      const basisName = isTickets ? '总票数' : '报名人数';
      const bountyQuick = t.type === 'entertainment_bounty' && !!t.dynamicRewards && !t.placesAuto && !t.rewardAuto;
      const text = (t.rewardAuto || bountyQuick) && trigVal < minP
        ? `⚡ 本场为动态奖励：${basisName}未满 ${minP}（当前 ${trigVal}），暂按固定奖励执行（下方手动表）；满 ${minP} 后自动按「报名 + Rebuy + Addon」门票池比例动态分配，大屏与选手端同步刷新（动态只发门票与积分，不发月票）。`
        : `⚡ 本场奖励圈随报名人数自动更新：当前 ${pl} 人报名 → 前 ${t.payoutPlaces || 0} 名进圈。每新增/退出/换购一名选手，进圈名次与每名奖励自动重算，大屏与选手端同步刷新（动态奖励只发放门票与积分，不发放月票）。`;
      return `
    <div style="margin:12px 0;padding:10px 14px;border-radius:10px;font-size:13px;color:var(--color-gold);background:rgba(201,162,75,0.08);border:1px solid rgba(201,162,75,0.2);">
      ${text}
    </div>`;
    })() : ''}

    <div class="control-panel">
      <div class="cp-header"><div style="font-size: 16px; font-weight: 600;">每名奖励明细（与发奖逻辑同源）</div></div>
      ${rewardCircleTableHtml(t)}
    </div>
  `;

  mainBody.innerHTML = html;
}

// ─── 榜单排名（分赛季 + 多榜单）────────────────────────────────────────────
// 一个页面看全部榜单：内置积分 / 自定义积分（大师积分等，来自建赛奖励「添加积分列」）/ 维度榜（胜率·进圈·参赛）。
// 与选手端「排名」页同源同口径（都走 GET /api/rankings?board=&season=）。
// 每个榜单可**单独设置默认赛季**（config.boardSeasons），也可一键把同一赛季套用到全部榜单。
let _rankSeasons = [];
let _rankDefaultSeasonId = '';
let _rankSeason = null;      // 当前查看赛季；null = 用该榜单自己的默认赛季
let _rankYear = 'all';       // 当前选中年份
let _rankBoard = 'points';   // 当前榜单 id
let _rankBoards = [];        // 榜单清单（内置积分 + 自定义积分 + 维度榜）
let _rankBoardSeasons = {};  // 各榜单的默认赛季配置（无该项 = 跟随全局默认）

function _seasonYearOf(s) {
  const d = new Date(s && s.startAt);
  return isNaN(d.getTime()) ? '' : String(d.getFullYear());
}
// 最新赛季：非归档中 startAt 最大；全部归档时依次回退「服务器默认赛季 → 全列表 startAt 最大」
// （与 server defaultDisplaySeasonId 口径一致：归档不产生「无默认」空档）；无任何赛季 → null
function _latestSeason(seasons, defaultSeasonId) {
  const l = (seasons || []).slice().sort((a, b) => new Date(b.startAt) - new Date(a.startAt));
  return l.find(s => !s.archived)
    || (defaultSeasonId ? l.find(s => s.id === defaultSeasonId) : null)
    || l[0] || null;
}
function _boardMeta(id) {
  return (_rankBoards || []).find(b => b.id === id)
    || { id: 'points', name: '积分', icon: '&#11088;', unit: '分', builtin: true };
}
function _boardName(id) { return _boardMeta(id).name; }
function _seasonLabel(sid) {
  if (!sid) return '跟随全局默认';
  if (sid === '__all__') return '终身累计';
  const s = (_rankSeasons || []).find(x => x.id === sid);
  return s ? s.name : sid;
}

// ── 榜单说明 / 段位说明编辑器 ──
// 每个榜单一套文案与称号门槛：内置榜有默认文案（按榜单类型推导），自定义积分榜（独立榜单）可完全自定义。
let _boardGuidesCache = null;
function guideTierRowHtml(t) {
  const x = t || {};
  return `<div class="bg-tier-row">
    <input class="input bg-t-ico" maxlength="4" placeholder="🏅" value="${escapeAttr(x.icon || '')}">
    <input class="input bg-t-name" maxlength="20" placeholder="称号名称，如：大师" value="${escapeAttr(x.name || '')}">
    <input class="input bg-t-min" type="number" min="0" placeholder="门槛分" value="${x.min != null ? x.min : ''}">
    <input class="input bg-t-desc" maxlength="80" placeholder="一句话释义（可选）" value="${escapeAttr(x.desc || '')}">
    <button class="btn btn-sm" onclick="this.parentNode.remove()" title="删除该档">✕</button>
  </div>`;
}
function addGuideTierRow(t) {
  const box = document.getElementById('bgTiers');
  if (!box) return;
  box.insertAdjacentHTML('beforeend', guideTierRowHtml(t));
}
async function openBoardGuideEditor() {
  try {
    const r = await adminApi('/api/admin/board-guides');
    _boardGuidesCache = r.boards || [];
  } catch (e) { return showToast('加载失败：' + (e.message || '网络异常')); }
  const b = _boardGuidesCache.find(x => x.id === _rankBoard) || _boardGuidesCache[0];
  if (!b) return showToast('暂无榜单');
  showModal({
    title: `榜单说明 · ${b.name}`,
    size: 'lg',
    body: `
      <div class="modal-tip" style="margin-bottom:10px;">
        这份说明会显示在选手端「排名」页的<b>榜单说明</b>按钮里，<b>每个榜单各自一套</b>（当前：${escapeHtml(b.name)} · 单位「${escapeHtml(b.unit)}」）。
        文案里用 <b>**双星号**</b> 包住的部分会高亮显示。下方「称号 / 门槛」留空则沿用积分段位表作对照。
      </div>
      <label class="form-label">说明文案</label>
      <textarea id="bg_intro" rows="6" style="width:100%;min-height:120px;padding:8px 10px;border-radius:8px;border:1px solid var(--color-border);background:var(--color-bg-2);color:var(--color-text);font-family:inherit;font-size:13px;line-height:1.6;resize:vertical;">${escapeHtml(b.intro || '')}</textarea>
      <div style="display:flex;align-items:center;justify-content:space-between;margin:14px 0 8px;">
        <label class="form-label" style="margin:0;">称号 / 门槛（可留空）</label>
        <button class="btn btn-sm" onclick="addGuideTierRow()">＋ 添加一档</button>
      </div>
      <div id="bgTiers">${(b.tiers || []).map(t => guideTierRowHtml(t)).join('')}</div>
    `,
    footer: `<button class="btn btn-primary" onclick="saveBoardGuide()">&#128190; 保存</button>
      <button class="btn" onclick="resetBoardGuide()">恢复默认</button>
      <button class="btn" onclick="closeModal()">取消</button>`,
  });
  // 逐行渲染时序号会因异步 DOM 而错位，这里统一重渲染一遍保证配色稳定
  const box = document.getElementById('bgTiers');
  if (box) box.innerHTML = (b.tiers || []).map(t => guideTierRowHtml(t)).join('');
}
async function saveBoardGuide() {
  const intro = (document.getElementById('bg_intro') || {}).value || '';
  const tiers = Array.from(document.querySelectorAll('#bgTiers .bg-tier-row')).map(row => ({
    icon: (row.querySelector('.bg-t-ico') || {}).value || '',
    name: (row.querySelector('.bg-t-name') || {}).value || '',
    min: parseInt((row.querySelector('.bg-t-min') || {}).value, 10) || 0,
    desc: (row.querySelector('.bg-t-desc') || {}).value || '',
  })).filter(t => String(t.name).trim());
  try {
    await adminApi('/api/admin/board-guides', { method: 'POST', body: JSON.stringify({ board: _rankBoard, intro, tiers }) });
    showToast('榜单说明已保存', 'success');
    closeModal();
  } catch (e) { showToast(e.message || '保存失败'); }
}
async function resetBoardGuide() {
  showConfirmModal('恢复默认说明', `把「<b>${escapeHtml(_boardName(_rankBoard))}</b>」的说明恢复为系统默认文案？`, async () => {
    try {
      await adminApi('/api/admin/board-guides', { method: 'POST', body: JSON.stringify({ board: _rankBoard, reset: true }) });
      showToast('已恢复默认', 'success');
      closeModal();
    } catch (e) { showToast(e.message || '操作失败'); }
  });
}

async function renderAdminRankings(headerActions, mainBody) {
  headerActions.innerHTML = `<button class="btn btn-sm" onclick="openCustomBoardsManager()">&#127941; 自定义榜单</button>
    <button class="btn btn-sm" onclick="openBoardGuideEditor()">&#128221; 榜单说明 / 段位</button>
    <button class="btn btn-sm" onclick="showAdminTierGuide()">&#127942; 积分段位表</button>`;
  mainBody.innerHTML = `<div class="empty-state"><div class="icon">&#128200;</div><div>加载中...</div></div>`;
  // 榜单清单 + 各榜单默认赛季：每次进入刷新，保证后台新增积分类型后立即可选
  try {
    const bd = await adminApi('/api/admin/board-seasons');
    _rankBoards = bd.boards || [];
    _rankBoardSeasons = bd.boardSeasons || {};
    _rankSeasons = bd.seasons || [];
    _rankDefaultSeasonId = bd.defaultSeasonId || '';
  } catch (e) {
    _rankBoards = [{ id: 'points', name: '积分', icon: '&#11088;', unit: '分', builtin: true }];
    _rankBoardSeasons = {};
    try {
      const sd = await adminApi('/api/admin/seasons');
      _rankSeasons = sd.seasons || [];
      _rankDefaultSeasonId = sd.defaultSeasonId || '';
    } catch (e2) { _rankSeasons = []; _rankDefaultSeasonId = ''; }
  }
  if (!_rankBoards.some(b => b.id === _rankBoard)) _rankBoard = 'points';
  _rankSeason = null; // 进入页面 → 交给服务端按「该榜单自己的默认赛季」解析
  await refreshAdminRankings(mainBody);
}

// ─── 自定义榜单：按「赛事类型 + 日期范围」统计内置积分 ───
window._cb = { boards: [], types: [], editingId: null, name: '', icon: '🏅', selected: {}, dateFrom: '', dateTo: '' };

async function openCustomBoardsManager() {
  try {
    const d = await adminApi('/api/admin/custom-boards');
    window._cb.boards = d.boards || [];
    window._cb.types = d.types || [];
  } catch (e) { showToast(e.message || '加载自定义榜单失败', 'error'); return; }
  window._cb.editingId = null; window._cb.name = ''; window._cb.icon = '🏅';
  window._cb.selected = {}; window._cb.dateFrom = ''; window._cb.dateTo = '';
  showModal({
    title: '🏅 自定义榜单 · 按赛事类型排名',
    size: 'lg',
    body: '<div id="cbWrap"></div>',
    footer: '<button class="btn" onclick="closeModal()">关闭</button>',
  });
  cbRender();
}

function cbBoardName(id) {
  const b = (window._cb.boards || []).find(x => x.id === id);
  return b ? b.name : id;
}
function cbSelectedTypes() {
  return Object.keys(window._cb.selected || {}).filter(k => window._cb.selected[k]);
}
function cbDesc(b) {
  const typeNames = (b.types || []).map(t => {
    const hit = (window._cb.types || []).find(x => x.id === t);
    return hit ? hit.name : t;
  });
  if (typeNames.length) {
    const range = (b.dateFrom || b.dateTo) ? ` · ${b.dateFrom || '不限'}~${b.dateTo || '不限'}` : '';
    return typeNames.join('、') + range;
  }
  return (b.tournamentIds || []).length + ' 场赛事（旧）';
}
function cbTypeRows() {
  const st = window._cb;
  const list = st.types || [];
  if (!list.length) return '<div class="cb-empty">没有可选赛事类型</div>';
  return `<div class="cb-typegrid">${list.map(t => {
    const on = !!st.selected[t.id];
    return `<label class="cb-trow${on ? ' on' : ''}">
      <input type="checkbox" ${on ? 'checked' : ''} onchange="cbToggle('${escapeAttr(t.id)}', this.checked)">
      <span class="cb-tname">${escapeHtml(t.name || t.id)}</span>
    </label>`;
  }).join('')}</div>`;
}
function cbToggle(id, on) {
  if (!window._cb.selected) window._cb.selected = {};
  if (on) window._cb.selected[id] = true; else delete window._cb.selected[id];
  cbRender();
}
function cbRender() {
  const wrap = document.getElementById('cbWrap');
  if (!wrap) return;
  const st = window._cb;
  const boardList = (st.boards || []).length
    ? st.boards.map(b => `<div class="cb-brow">
        <div class="cb-bmain">
          <b>${escapeHtml(b.icon || '🏅')} ${escapeHtml(b.name)}</b>
          <span class="cb-bmeta">${escapeHtml(cbDesc(b))}</span>
        </div>
        <div class="cb-bacts">
          <button class="btn btn-sm" onclick="cbEdit('${escapeAttr(b.id)}')">编辑</button>
          <button class="btn btn-sm btn-danger" onclick="cbDelete('${escapeAttr(b.id)}')">删除</button>
        </div>
      </div>`).join('')
    : '<div class="cb-empty">还没有自定义榜单，在右侧创建。</div>';
  wrap.innerHTML = `
    <div class="cb-grid">
      <div class="cb-col">
        <div class="cb-sec-title">已有榜单（${(st.boards || []).length}）</div>
        <div class="cb-blist">${boardList}</div>
      </div>
      <div class="cb-col">
        <div class="cb-sec-title">${st.editingId ? '编辑 · ' + escapeHtml(cbBoardName(st.editingId)) : '新建榜单'}</div>
        <div class="cb-form">
          <div class="cb-frow">
            <input class="input" maxlength="20" placeholder="榜单名称（≤20 字）" value="${escapeAttr(st.name || '')}" oninput="window._cb.name=this.value">
            <input class="input" maxlength="2" style="max-width:84px;text-align:center;" placeholder="🏅" value="${escapeAttr(st.icon || '')}" oninput="window._cb.icon=this.value">
          </div>
          <div class="cb-thint">勾选赛事类型（可多选）：已选 <b>${cbSelectedTypes().length}</b> 种。按所选类型的内置积分累计排名。</div>
          ${cbTypeRows()}
          <div class="cb-frow">
            <input class="input" type="date" title="开始日期（含）" value="${escapeAttr(st.dateFrom || '')}" oninput="window._cb.dateFrom=this.value">
            <input class="input" type="date" title="结束日期（含）" value="${escapeAttr(st.dateTo || '')}" oninput="window._cb.dateTo=this.value">
          </div>
          <div class="cb-thint">日期范围可留空（不限）；按比赛结算日筛选。</div>
          <div class="cb-fbtns">
            <button class="btn btn-primary" onclick="cbSave()">${st.editingId ? '保存修改' : '创建榜单'}</button>
            ${st.editingId ? '<button class="btn" onclick="cbReset()">取消编辑</button>' : ''}
          </div>
        </div>
      </div>
    </div>`;
}
function cbReset() {
  window._cb.editingId = null; window._cb.name = ''; window._cb.icon = '🏅';
  window._cb.selected = {}; window._cb.dateFrom = ''; window._cb.dateTo = '';
  cbRender();
}
function cbEdit(id) {
  const b = (window._cb.boards || []).find(x => x.id === id);
  if (!b) return;
  const sel = {};
  (b.types || []).forEach(t => { sel[t] = true; });
  window._cb.editingId = id; window._cb.name = b.name; window._cb.icon = b.icon || '🏅';
  window._cb.selected = sel; window._cb.dateFrom = b.dateFrom || ''; window._cb.dateTo = b.dateTo || '';
  cbRender();
}
async function cbSave() {
  const st = window._cb;
  const name = String(st.name || '').trim();
  const types = cbSelectedTypes();
  if (!name) return showToast('请填写榜单名称', 'error');
  if (!types.length) return showToast('请至少勾选一个赛事类型', 'error');
  try {
    const payload = {
      action: st.editingId ? 'update' : 'create', name, icon: st.icon || '🏅',
      types, dateFrom: st.dateFrom || '', dateTo: st.dateTo || '',
    };
    if (st.editingId) payload.id = st.editingId;
    const r = await adminApi('/api/admin/custom-boards', { method: 'POST', body: JSON.stringify(payload) });
    window._cb.boards = r.boards || [];
    showToast(st.editingId ? '榜单已更新' : '榜单已创建', 'success');
    cbReset();
  } catch (e) { showToast(e.message || '保存失败', 'error'); }
}
async function cbDelete(id) {
  const b = (window._cb.boards || []).find(x => x.id === id);
  if (!b) return;
  if (!confirm(`确定删除自定义榜单「${b.name}」？`)) return;
  try {
    const r = await adminApi('/api/admin/custom-boards', { method: 'POST', body: JSON.stringify({ action: 'delete', id }) });
    window._cb.boards = r.boards || [];
    if (window._cb.editingId === id) cbReset(); else cbRender();
    showToast('已删除', 'success');
  } catch (e) { showToast(e.message || '删除失败', 'error'); }
}

// ─── 特殊奖励（按名次自定义文字奖品 · 由管理员手动发放，系统不自动发）───
window._sp = { rows: 3, cache: [], pending: [] };

function spPlaceholder(i) {
  const demo = ['奖杯 + 纪念 T 恤', '蓝牙耳机', '定制筹码盒', '品牌鸭舌帽', '纪念徽章'];
  return '如：' + (demo[(i - 1) % demo.length]);
}

// 内联面板（不新开弹窗：项目只有单一 modal 容器，嵌套会冲掉建赛表单）
function toggleSpecialPrizePanel() {
  const box = document.getElementById('ct_specialPanel');
  const rowsBox = document.getElementById('spRows');
  if (!box) return;
  const showing = box.style.display !== 'none';
  if (showing && rowsBox) { box.style.display = 'none'; return; }
  const placesEl = document.getElementById('ct_payoutPlaces');
  const places = Math.max(0, parseInt((placesEl || {}).value, 10) || 0);
  window._sp.cache = (window._specialPrizesCache || []).map(x => ({ ...x }));
  window._sp.rows = Math.max(places, window._sp.rows || 0, 3);
  box.style.display = 'block';
  box.innerHTML = `
    <div class="sp-panel">
      <div class="sp-ptitle">🎁 特殊奖励 · 按名次自定义奖品（<b>由管理员手动发放</b>）</div>
      <div class="bulk-hint" style="margin:4px 0 10px;line-height:1.7;">
        填写实物 / 定制奖品（纯文字，每个名次可完全不同）。系统<b>不会自动发放</b>，只写进选手战绩并进入「待发奖品」清单，
        赛后由管理员发放并登记。奖励门票 / 月票 / 积分仍按上表自动结算。
      </div>
      <div id="spRows"></div>
      <div style="display:flex;gap:8px;margin-top:10px;flex-wrap:wrap;">
        <button type="button" class="btn btn-sm" onclick="spAddRow()">&#10133; 增加一个名次</button>
        <button type="button" class="btn btn-sm" onclick="spSaveToForm()">保存到表单</button>
        <button type="button" class="btn btn-sm" onclick="toggleSpecialPrizePanel()">收起</button>
      </div>
    </div>`;
  spRenderRows();
}

function spRenderRows() {
  const box = document.getElementById('spRows');
  if (!box) return;
  const cache = window._sp.cache || [];
  const getP = (pl) => { const h = cache.find(x => Number(x.place) === pl); return h ? (h.prize || '') : ''; };
  let html = '';
  for (let i = 1; i <= window._sp.rows; i++) {
    html += `<div class="sp-row">
      <span class="sp-place">第 ${i} 名</span>
      <input class="input input-sm" maxlength="120" placeholder="${escapeAttr(spPlaceholder(i))}" value="${escapeAttr(getP(i))}" oninput="spSet(${i}, this.value)">
      <button type="button" class="btn btn-xs btn-danger" title="删除该名次" onclick="spRemoveRow(${i})">×</button>
    </div>`;
  }
  box.innerHTML = html;
}

function spSet(place, val) {
  const cache = window._sp.cache || (window._sp.cache = []);
  const idx = cache.findIndex(x => Number(x.place) === Number(place));
  const rec = { place: Number(place), prize: String(val || '') };
  if (idx >= 0) cache[idx] = rec; else cache.push(rec);
}

function spAddRow() {
  window._sp.rows = (window._sp.rows || 3) + 1;
  spRenderRows();
}

function spRemoveRow(place) {
  const cache = window._sp.cache || [];
  // 删除该名次并重排后续名次（保持连续）
  window._sp.cache = cache
    .filter(x => Number(x.place) !== Number(place))
    .map(x => Number(x.place) > Number(place) ? { ...x, place: Number(x.place) - 1 } : x);
  window._sp.rows = Math.max(1, (window._sp.rows || 3) - 1);
  spRenderRows();
}

function spSaveToForm() {
  window._specialPrizesCache = (window._sp.cache || [])
    .map(x => ({ place: Math.max(1, parseInt(x.place, 10) || 1), prize: String(x.prize || '').trim() }))
    .filter(x => x.prize)
    .sort((a, b) => a.place - b.place);
  showToast(window._specialPrizesCache.length
    ? `已保存 ${window._specialPrizesCache.length} 个名次的特殊奖品（保存比赛后生效）`
    : '已清空特殊奖品', 'success');
  spRenderRows();
}

function openSpecialPrizePendingModal() {
  showModal({
    title: '🎁 待发特殊奖品',
    size: 'lg',
    body: '<div class="bulk-hint" style="margin-bottom:10px;line-height:1.7;">赛事结算后，配置了特殊奖品的获奖选手会出现在这里；发放实物后点「标记已发放」登记。</div><div id="spPending"><div class="bulk-hint">加载中…</div></div>',
    footer: '<button class="btn" onclick="closeModal()">关闭</button>',
  });
  spRenderPending();
}

async function spRenderPending() {
  const box = document.getElementById('spPending');
  if (!box) return;
  try {
    const d = await adminApi('/api/admin/special-prizes/pending');
    const rows = d.pending || [];
    if (!rows.length) {
      box.innerHTML = '<div class="bulk-hint">暂无待发放的特殊奖品。设有特殊奖品的赛事结算后，获奖选手会出现在这里。</div>';
      return;
    }
    box.innerHTML = rows.map(r => `
      <div class="sp-prow">
        <div class="sp-pmain">
          <b>${escapeHtml(r.prize)}</b>
          <span class="sp-pmeta">${escapeHtml(r.nickname || '')}${r.memberNo ? ' #' + String(r.memberNo).padStart(6, '0') : ''} · 第 ${r.position} 名 · ${escapeHtml(r.tournamentName || '')}${r.date ? ' · ' + String(r.date).slice(0, 10) : ''}</span>
        </div>
        <button class="btn btn-sm btn-primary" onclick="spIssue('${escapeAttr(r.userId)}','${escapeAttr(r.tournamentId)}',this)">标记已发放</button>
      </div>`).join('') + (d.total > rows.length ? `<div class="bulk-hint">仅显示最近 ${rows.length} 条，共 ${d.total} 条</div>` : '');
  } catch (e) {
    box.innerHTML = `<div class="bulk-hint" style="color:var(--color-red);">加载失败：${escapeHtml(e.message || '')}</div>`;
  }
}

async function spIssue(userId, tournamentId, btn) {
  if (btn) { btn.disabled = true; btn.textContent = '处理中…'; }
  try {
    await adminApi('/api/admin/special-prizes/issue', { method: 'POST', body: JSON.stringify({ userId, tournamentId }) });
    showToast('已标记为已发放', 'success');
    spRenderPending();
  } catch (e) {
    showToast(e.message || '操作失败', 'error');
    if (btn) { btn.disabled = false; btn.textContent = '标记已发放'; }
  }
}

function adminSeasonStatusLabel(s) {
  if (s.archived) return '（已归档）';
  const a = new Date(s.startAt).getTime(), b = new Date(s.endAt).getTime(), now = Date.now();
  if (now < a) return '（未开始）';
  if (now > b) return '（已结束）';
  return '（进行中）';
}

// 切换榜单：每个榜单有自己的默认赛季，切过来先按它自己的配置展示
function onAdminRankBoard(id) {
  if (_rankBoard === id) return;
  _rankBoard = id;
  _rankSeason = null;
  refreshAdminRankings(document.getElementById('mainBody'));
}
// 年份切换：默认选中该年最新赛季；选「全部年份」→ 终身累计
function onRankYearChange(year) {
  _rankYear = year;
  if (year === 'all') {
    _rankSeason = '__all__';
  } else {
    const list = _rankSeasons.filter(s => _seasonYearOf(s) === String(year))
      .sort((a, b) => new Date(b.startAt) - new Date(a.startAt));
    _rankSeason = list.length ? list[0].id : '__all__';
  }
  refreshAdminRankings(document.getElementById('mainBody'));
}

function onRankSeasonChange(v) {
  _rankSeason = v;
  refreshAdminRankings(document.getElementById('mainBody'));
}

// 设置「当前榜单」的默认赛季（空 = 跟随全局默认）
async function onAdminBoardDefaultSeason(v) {
  try {
    await adminApi('/api/admin/board-seasons', { method: 'POST', body: JSON.stringify({ board: _rankBoard, seasonId: v }) });
    if (v) _rankBoardSeasons[_rankBoard] = v; else delete _rankBoardSeasons[_rankBoard];
    showToast(`「${_boardName(_rankBoard)}」默认赛季已设为「${_seasonLabel(v)}」`, 'success');
    _rankSeason = null;
    refreshAdminRankings(document.getElementById('mainBody'));
  } catch (e) { showToast(e.message || '设置失败'); }
}
// 一键统一：把「当前查看的赛季」套用到全部榜单（之后仍可逐个单独调整）
async function onAdminBoardSeasonAll() {
  const v = _rankSeason || '__all__';
  showConfirmModal('统一全部榜单的赛季',
    `把「<b>${escapeHtml(_seasonLabel(v))}</b>」设为<b>全部榜单</b>的默认赛季？<br><span style="font-size:12px;color:var(--color-text-dim);">之后仍可在下方下拉里逐个榜单单独调整。</span>`,
    async () => {
      try {
        const r = await adminApi('/api/admin/board-seasons', { method: 'POST', body: JSON.stringify({ all: v }) });
        (r.affected || []).forEach(id => { _rankBoardSeasons[id] = v; });
        showToast(`已应用到全部榜单（${(r.affected || []).length} 个）`, 'success');
        refreshAdminRankings(document.getElementById('mainBody'));
      } catch (e) { showToast(e.message || '设置失败'); }
    });
}

async function refreshAdminRankings(mainBody) {
  mainBody.innerHTML = `<div class="empty-state"><div class="icon">&#128200;</div><div>加载中...</div></div>`;
  try {
    // season 缺省 → 服务端按该榜单自己的默认赛季解析
    const q = '/api/rankings?board=' + encodeURIComponent(_rankBoard)
      + (_rankSeason === null ? '' : '&season=' + encodeURIComponent(_rankSeason));
    const data = await adminApi(q);
    const resolved = data.seasonId || '__all__';
    _rankSeason = resolved; // 与服务端保持一致（切换器高亮、口径说明都靠它）
    // 年份下拉必须跟着赛季走，否则会出现「赛季=本赛季、年份=全部年份」的错位
    if (_rankSeason === '__all__') {
      _rankYear = 'all';
    } else {
      const _sObj = _rankSeasons.find(s => s.id === _rankSeason);
      _rankYear = _sObj ? _seasonYearOf(_sObj) : (_rankYear === 'all' ? 'all' : _rankYear);
    }
    const rankings = data.rankings || [];
    const meta = _boardMeta(data.board || _rankBoard);
    const boardName = data.boardName || meta.name;
    const boardUnit = data.boardUnit || meta.unit || '分';
    const isMetric = !!meta.metric;
    // 榜首列名：积分类榜单口径是「赛季」，维度榜本身就是赛季内比例/次数，故不加「赛季」前缀（避免与「赛季参赛」撞名）
    const boardColLabel = (isMetric ? '' : '赛季') + boardName;

    const curSeason = _rankSeasons.find(s => s.id === _rankSeason);
    const seasonName = _rankSeason === '__all__' ? '终身累计'
      : (_rankSeason === '__unsorted__' ? '未归类' : (curSeason ? curSeason.name : _rankSeason));
    const rangeHint = curSeason ? `（${formatSeasonDate(curSeason.startAt)} ~ ${formatSeasonDate(curSeason.endAt)}）` : '';

    // 年份选项（去重倒序）+ 全部年份
    const years = Array.from(new Set(_rankSeasons.map(_seasonYearOf).filter(Boolean)))
      .sort((a, b) => Number(b) - Number(a));
    let yearOpts = '';
    years.forEach(y => { yearOpts += `<option value="${escapeAttr(y)}"${String(_rankYear) === String(y) ? ' selected' : ''}>${escapeHtml(y)} 年</option>`; });
    yearOpts += `<option value="all"${_rankYear === 'all' ? ' selected' : ''}>全部年份</option>`;
    // 赛季选项（该年份下，倒序）；全部年份 → 仅终身累计
    let seasonOpts = '';
    if (_rankYear === 'all') {
      seasonOpts += `<option value="__all__" selected>全部 · 终身累计</option>`;
    } else {
      _rankSeasons.filter(s => _seasonYearOf(s) === String(_rankYear))
        .sort((a, b) => new Date(b.startAt) - new Date(a.startAt))
        .forEach(s => {
          seasonOpts += `<option value="${escapeAttr(s.id)}"${_rankSeason === s.id ? ' selected' : ''}>${escapeHtml(s.name)}${adminSeasonStatusLabel(s)}</option>`;
        });
    }
    // 「该榜单默认赛季」下拉（'' = 跟随全局默认）
    const boardDefault = _rankBoardSeasons[_rankBoard] || '';
    let defOpts = `<option value=""${boardDefault ? '' : ' selected'}>跟随全局默认（${escapeHtml(_seasonLabel(_rankDefaultSeasonId))}）</option>`;
    defOpts += `<option value="__all__"${boardDefault === '__all__' ? ' selected' : ''}>终身累计</option>`;
    _rankSeasons.slice().sort((a, b) => new Date(b.startAt) - new Date(a.startAt)).forEach(s => {
      defOpts += `<option value="${escapeAttr(s.id)}"${boardDefault === s.id ? ' selected' : ''}>${escapeHtml(s.name)}${adminSeasonStatusLabel(s)}</option>`;
    });

    // 榜单芯片
    const chips = _rankBoards.map(b => `
      <button type="button" class="rank-board-chip${b.id === _rankBoard ? ' on' : ''}${b.metric ? ' metric' : ''}"
        onclick="onAdminRankBoard('${escapeAttr(b.id)}')">
        <span class="rbc-ico">${b.icon || '&#11088;'}</span>${escapeHtml(b.name)}
      </button>`).join('');

    const selectorHtml = `
      <div class="control-panel rk-bar">
        <div class="rk-chips">${chips}</div>
        <div class="rk-row">
          <span class="rk-k">年份</span>
          <select class="input" id="rankYearSelect" style="width:auto;min-width:110px;" onchange="onRankYearChange(this.value)">${yearOpts}</select>
          <span class="rk-k">赛季</span>
          <select class="input" id="rankSeasonSelect" style="width:auto;min-width:190px;" onchange="onRankSeasonChange(this.value)">${seasonOpts}</select>
          <span class="rk-k">该榜单默认赛季</span>
          <select class="input" id="rankBoardDefSelect" style="width:auto;min-width:200px;" onchange="onAdminBoardDefaultSeason(this.value)">${defOpts}</select>
          <button class="btn btn-sm" onclick="onAdminBoardSeasonAll()">套用到全部榜单</button>
        </div>
        <div class="rk-hint">
          「<b>${escapeHtml(boardName)}</b>」<span style="color:var(--color-text-dim);">${meta.master
            ? '仅统计大师赛场次的内置积分'
            : meta.custom
            ? `按所选赛事类型${meta.types && meta.types.length ? '（' + escapeHtml(meta.types.join('、')) + '）' : ''}${meta.dateFrom || meta.dateTo ? ` · ${escapeHtml(meta.dateFrom || '不限')}~${escapeHtml(meta.dateTo || '不限')}` : ''}累计内置积分`
            : isMetric
            ? (meta.id === 'winrate' ? '按胜率（冠军场次 ÷ 参赛场次）排名' : (meta.id === 'cashes' ? '按进圈场次排名' : '按参赛场次排名'))
            : '按所选赛季的榜内积分从高到低排名'}</span>。<span style="font-size:11px;color:var(--color-text-dim);">版本 ${escapeHtml(String(FRONT_BUILD || '-').slice(-8))}</span>
        </div>
      </div>`;

    if (!rankings.length) {
      mainBody.innerHTML = selectorHtml + `<div class="control-panel" style="margin-top:14px;padding:40px 20px;"><div class="empty-state"><div class="icon">&#127941;</div><div>「${escapeHtml(boardName)}」在「${escapeHtml(seasonName)}」暂无数据<br><span style="font-size:12px;color:var(--color-text-dim);">${isMetric ? '该榜单由已结算比赛的战绩统计而来，赛季内有参赛记录即会出现' : '比赛结束后，名次奖励会自动累计到对应榜单'}</span></div></div></div>`;
      return;
    }
    const medal = (i) => i === 0 ? '🥇' : i === 1 ? '🥈' : i === 2 ? '🥉' : '';
    const fmtVal = (v) => (boardUnit === '%' ? (Number(v) || 0) : (Number(v) || 0));
    let html = selectorHtml + `
      <div class="control-panel" style="margin-top: 14px; padding: 0 20px 16px;">
        <div class="table-scroll">
        <table class="data-table sticky-first">
          <thead>
            <tr><th>排名</th><th>编号</th><th>昵称</th><th>账户段位</th>
              <th class="t-num">${escapeHtml(boardColLabel)}<span class="th-unit">（${escapeHtml(boardUnit)}）</span></th>
              <th class="t-num">赛季参赛</th><th class="t-num">赛季进圈</th><th class="t-num">赛季冠军</th>
              <th class="t-num">总参赛</th><th class="t-num">总进圈</th><th class="t-num">总冠军</th><th class="t-num">总积分</th></tr>
          </thead>
          <tbody>`;
    rankings.forEach((r, i) => {
      const tier = r.tier || {};
      const life = r.lifetime || {};
      html += `
        <tr style="cursor:pointer;" onclick="showAdminPlayerProfile('${r.id}')">
          <td><strong>${medal(i)} ${i + 1}</strong></td>
          <td style="color:var(--color-text-dim);white-space:nowrap;">#${String(r.memberNo || 0).padStart(7, '0')}</td>
          <td>
            <strong>${escapeHtml(r.nickname)}</strong>
            ${r.phone ? `<div style="font-size:11px;color:var(--color-text-dim);margin-top:1px;">${escapeHtml(r.phone)}</div>` : ''}
          </td>
          <td><span class="badge" style="color:${tier.tierColor || '#888'};border:1px solid ${tier.tierColor || '#888'};">${tier.tierIcon || ''} ${tier.tierName || '新手'}</span></td>
          <td class="t-num">
            <strong style="color:var(--color-gold);">${fmtVal(r.points)}</strong>
            ${r.boardTier && r.boardTier.tierName ? `<div class="rk-btier" style="color:${r.boardTier.tierColor || 'inherit'};">${escapeHtml(r.boardTier.tierIcon || '')} ${escapeHtml(r.boardTier.tierName)}</div>` : ''}
          </td>
          <td class="t-num">${r.participations || 0}</td>
          <td class="t-num">${r.cashes || 0}</td>
          <td class="t-num"><strong>${r.wins || 0}</strong></td>
          <td class="t-num">${life.participations || 0}</td>
          <td class="t-num">${life.cashes || 0}</td>
          <td class="t-num"><strong>${life.wins || 0}</strong></td>
          <td class="t-num">${(life.boardPoints !== undefined ? life.boardPoints : life.points) || 0}</td>
        </tr>`;
    });
    html += `</tbody></table></div></div>`;
    mainBody.innerHTML = html;
  } catch (e) {
    mainBody.innerHTML = `<div class="empty-state"><div class="icon">&#128679;</div><div>加载失败：${escapeHtml(e.message || '网络异常')}<br><span style="font-size:12px;color:var(--color-text-dim);">请确认服务器已启动并已连接</span></div></div>`;
  }
}
// 管理后台查看选手档案：memberNoOrId 主键（id/编号/手机号）+ fallbackKeys 兜底；返回解析到的用户 id 供自愈，失败 null
async function showAdminPlayerProfile(memberNoOrId, fallbackKeys) {
  const keys = [memberNoOrId]
    .concat(Array.isArray(fallbackKeys) ? fallbackKeys : (fallbackKeys ? [fallbackKeys] : []))
    .map(k => String(k == null ? '' : k).trim())
    .filter((k, i, arr) => k && arr.indexOf(k) === i);
  let data = null, lastErr = null;
  for (const k of keys) {
    try { data = await adminApi('/api/user-profile/' + encodeURIComponent(k)); break; }
    catch (e) { lastErr = e; }
  }
  if (!data || !data.user) {
    showToast('加载档案失败：' + ((lastErr && lastErr.message) || '网络异常'));
    return null;
  }
  try {
    const u = data.user;
    const h = data.recentHistory || [];
    const stats = u.stats || {};
    const tier = u.tier || null;
    // 双口径：lifetime（总计，全部累计）｜ season（本赛季，段位依据）
    const _life = (stats && stats.lifetime) || {};
    const _ss = (stats && stats.season) || {};
    const _hasSeason = !!(u.seasonId && u.seasonId !== '__all__');
    const _fmtD = (iso) => { try { const d = new Date(iso); return isNaN(d.getTime()) ? '' : d.toLocaleDateString('zh-CN'); } catch (e) { return ''; } };
    const _rate = (o) => (o && o.participations ? Math.round(((o.cashes || 0) / o.participations) * 100) + '%' : '—');
    // 头像安全渲染：仅白名单 dataURL 才按图片显示
    const isSafeImg = !!(u.avatar && /^data:image\/(png|jpe?g|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(u.avatar));
    const avatarText = u.avatar && !isSafeImg && u.avatar.length <= 20 ? u.avatar : (u.nickname || '?').charAt(0);
    const avatarHtml = isSafeImg
      ? `<img src="${u.avatar}" class="pp-avatar" alt="头像">`
      : `<div class="pp-avatar pp-avatar-letter">${escapeHtml(avatarText)}</div>`;
    const infoRow = (k, v) => `<div class="pp-row"><span class="pp-k">${k}</span><span class="pp-v">${v}</span></div>`;
    const invs = Array.isArray(u.invitations) ? u.invitations : [];
    const invUnused = invs.filter(x => !x.used).length;
    const assetCell = (label, val, cls, icon) =>
      `<div class="pp-asset ${cls || ''}"><div class="pp-asset-val">${icon ? `<span class="pp-asset-ico">${icon}</span>` : ''}${val}</div><div class="pp-asset-lbl">${label}</div></div>`;
    // 口径分区标题：左侧色块 pill 标明口径（总计 = 全量累计；本赛季 = 段位依据），右侧补充说明
    const secHead = (pill, cls, note) =>
      `<div class="pp-sec-head"><span class="pp-pill ${cls || ''}">${pill}</span><span class="pp-sec-note">${note}</span></div>`;
    showModal({
      title: '选手档案',
      size: 'pp',
      body: `
      <div class="pp-card" style="--pp-accent:${tier && tier.tierColor ? tier.tierColor : 'var(--color-gold)'}">
        <div class="pp-head">
          <div class="pp-glow"></div>
          <div class="pp-avatar-ring">${avatarHtml}</div>
          <div class="pp-head-main">
            <div class="pp-name">${escapeHtml(u.nickname)}<span class="pp-no">#${String(u.memberNo || 0).padStart(7, '0')}</span></div>
            <div class="pp-badges">
              ${tier ? `<span class="pp-tier-badge" style="color:${tier.tierColor};">${tier.tierIcon} ${escapeHtml(tier.tierName)}</span>` : ''}
              <span class="pp-tier-badge" style="color:var(--color-text-dim);">${u.phone ? '&#128241; ' + escapeHtml(u.phone) : '未填手机号'}</span>
            </div>
          </div>
        </div>
        <div class="pp-info">
          ${infoRow('账号名', `<code>${escapeHtml(u.username || '-')}</code><span class="pp-hint">注册后不可修改</span>`)}
          ${infoRow('邮箱', `${escapeHtml(u.email || '未绑定')}${u.email ? ` <span class="badge ${u.emailVerified ? 'badge-registered' : 'badge-finished'}">${u.emailVerified ? '已验证' : '未验证'}</span>` : ''}`)}
          ${infoRow('手机号', escapeHtml(u.phone || '未填写'))}
          ${infoRow('编号', `#${String(u.memberNo || 0).padStart(7, '0')}`)}
        </div>
        ${(() => {
          // 账户资产按「隔离层级」分组展示：门店资产（余额/门票，跟门店走）与通用资产（不绑门店）分开，
          // 避免多门店下把「主店余额」误读成用户全部余额。
          const list = Array.isArray(u.storeAssetList) ? u.storeAssetList : [];
          const multi = (__storeList || []).length > 1 || list.length > 1;
          // 单行渲染（dim=true 时淡化，用于折叠的 0 资产门店）
          const storeRow = (s, dim) => `
            <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 10px;border-radius:8px;background:var(--color-bg-soft);font-size:13px;${dim ? 'opacity:.55;' : ''}">
              <span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">&#127978; ${escapeHtml(storeDisplayName(s.storeName || s.storeId))}${s.isMain ? ' <span style="font-size:11px;color:var(--color-text-dim);">主店</span>' : ''}</span>
              <span style="white-space:nowrap;">余额 <b style="color:var(--color-gold);">¥${(Number(s.balance) || 0).toLocaleString()}</b> · 门票 <b>${s.ticket || 0}</b> 张</span>
            </div>`;
          // 门店管理员：服务端已仅返回本店，直接展示（含本店，可能 0）；超管：默认只显示「有余额或有门票」的门店，0 资产门店折叠，避免门店过多刷屏
          let storeRows, collapseHtml;
          if (isStoreAdminMe()) {
            storeRows = list.map(s => storeRow(s, false)).join('');
            collapseHtml = '';
          } else {
            const nz = list.filter(s => (Number(s.balance) || 0) !== 0 || (Number(s.ticket) || 0) !== 0);
            const zero = list.filter(s => (Number(s.balance) || 0) === 0 && (Number(s.ticket) || 0) === 0);
            storeRows = nz.map(s => storeRow(s, false)).join('')
              || '<div style="font-size:13px;color:var(--color-text-dim);">该选手在所有启用门店均无余额与门票</div>';
            collapseHtml = zero.length ? `
            <div id="ppStoreHidden" style="display:none;flex-direction:column;gap:6px;padding:2px 0;">${zero.map(s => storeRow(s, true)).join('')}</div>
            <button class="btn btn-sm" style="margin-top:4px;align-self:flex-start;" onclick="(()=>{const e=document.getElementById('ppStoreHidden');e.style.display=e.style.display==='none'?'flex':'none';})()">展开 ${zero.length} 家无资产门店</button>` : '';
          }
          return `
        <div class="pp-sec">
          ${secHead('门店资产', 'pp-pill-total', multi ? '按门店独立核算：A 店余额 / 门票不能在 B 店使用' : '门店隔离资产')}
          <div style="display:flex;flex-direction:column;gap:6px;padding:2px 0;">
            ${storeRows}
          </div>
          ${collapseHtml}
        </div>
        <div class="pp-sec">
          ${secHead('通用资产', 'pp-pill-season', '不绑门店 · 任意门店可核销')}
          <div class="pp-assets">
            ${assetCell('月票', `${u.monthlyTickets || 0} 张`, 'monthly', '🎟')}
            ${assetCell('冠军卡', `${u.championCards || 0} 张`, 'champion', '🏆')}
            ${assetCell('邀请函', `${invUnused}/${invs.length}`, 'invite', '✉')}
          </div>
        </div>`;
        })()}
        <div class="pp-sec">
          ${secHead('总计', 'pp-pill-total', '全部赛事累计 · 不随赛季变化')}
          <div class="pp-stats">
            <div class="pp-stat"><div class="pp-stat-num" style="color:var(--color-gold);">${_life.points || 0}</div><div class="pp-stat-lbl">总积分</div></div>
            <div class="pp-stat"><div class="pp-stat-num">${_life.participations || 0}</div><div class="pp-stat-lbl">总参赛</div></div>
            <div class="pp-stat"><div class="pp-stat-num">${_life.cashes || 0}</div><div class="pp-stat-lbl">总进圈</div></div>
            <div class="pp-stat"><div class="pp-stat-num" style="color:var(--color-gold);">${_life.wins || 0}</div><div class="pp-stat-lbl">总冠军</div></div>
          </div>
          <div class="pp-sec-sub">总亚军 ${_life.runnerUps || 0} · 总季军 ${_life.thirds || 0} · 总进圈率 ${_rate(_life)}</div>
        </div>
        ${_hasSeason ? `
        <div class="pp-sec pp-sec--season">
          ${secHead(`本赛季 · ${escapeHtml(u.seasonName || '')}`, 'pp-pill-season', `${u.seasonStartAt && u.seasonEndAt ? _fmtD(u.seasonStartAt) + ' ~ ' + _fmtD(u.seasonEndAt) + ' · ' : ''}段位依据`)}
          <div class="pp-stats">
            <div class="pp-stat"><div class="pp-stat-num" style="color:var(--color-gold);">${_ss.points || 0}</div><div class="pp-stat-lbl">赛季积分</div></div>
            <div class="pp-stat"><div class="pp-stat-num">${_ss.participations || 0}</div><div class="pp-stat-lbl">赛季参赛</div></div>
            <div class="pp-stat"><div class="pp-stat-num">${_ss.cashes || 0}</div><div class="pp-stat-lbl">赛季进圈</div></div>
            <div class="pp-stat"><div class="pp-stat-num" style="color:var(--color-gold);">${_ss.wins || 0}</div><div class="pp-stat-lbl">赛季冠军</div></div>
          </div>
          <div class="pp-sec-sub">赛季亚军 ${_ss.runnerUps || 0} · 赛季季军 ${_ss.thirds || 0} · 赛季进圈率 ${_rate(_ss)}</div>
        </div>` : `
        <div class="pp-sec pp-sec--season">
          ${secHead('本赛季', 'pp-pill-season', '尚未配置赛季 · 段位按累计积分评级')}
        </div>`}
        ${(() => {
          // 独立榜单（自定义积分：大师分等）——与内置积分分开呈现，含「本赛季 / 总计」两口径
          const types = (u.scoreTypes || []).filter(t => t && !t.archived);
          if (!types.length) return '';
          const sv = u.scoreView || { season: {}, lifetime: {} };
          const cards = types.map(t => {
            const life = Number((sv.lifetime || {})[t.id]) || 0;
            const sea = Number((sv.season || {})[t.id]) || 0;
            return `<div class="pp-stat">
              <div class="pp-stat-num" style="color:#b07cff;">${life}</div>
              <div class="pp-stat-lbl">${escapeHtml(t.icon || '')} ${escapeHtml(t.name)}</div>
              <div class="pp-sec-sub" style="margin-top:2px;padding:0;">本赛季 ${sea}</div>
            </div>`;
          }).join('');
          return `<div class="pp-sec">
            ${secHead('独立榜单', 'pp-pill-score', '自定义积分：不占资产 · 不影响段位 · 各自分赛季')}
            <div class="pp-stats">${cards}</div>
          </div>`;
        })()}
      </div>
      <div class="pp-history-title">
        <svg class="pp-ico" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M4 20V10M10 20V4M16 20v-7M2 20h20"/></svg>
        最近战绩<span style="color:var(--color-text-dim);font-weight:400;font-size:12px;">（${h.length} 场）</span>
      </div>
      ${h.length === 0
        ? `<div class="pp-empty">暂无比赛记录</div>`
        : `<div class="pp-history">` + h.map(rec => {
            const posCls = rec.position === 1 ? 'pp-champ' : rec.position === 2 ? 'pp-runner' : rec.position === 3 ? 'pp-third' : '';
            const podCls = [1, 2, 3].indexOf(rec.position) >= 0 ? ' pp-rec--p' + rec.position : '';
            const posBadge = [1, 2, 3].indexOf(rec.position) >= 0
              ? `<span class="pp-pos-badge pp-pos-${rec.position}">${rec.position === 1 ? '🏆 ' : ''}${rec.position === 1 ? '冠军' : rec.position === 2 ? '亚军' : '季军'}</span>`
              : `<span class="pp-pos-badge">第 ${rec.position} 名</span>`;
            const reward = [rec.ticketsAwarded ? `🎫+${rec.ticketsAwarded}` : '', rec.monthlyAwarded ? `🎟+${rec.monthlyAwarded}` : '', rec.points ? `⭐+${rec.points}` : ''].filter(Boolean).join(' · ');
            const farmTag = rec.pointsBlocked
              ? `<span class="anti-farm-tag" title="${escapeAttr((rec.pointsBlocked.reasons || []).join('；'))}">🛡 积分未计入（防刷分）</span>`
              : '';
            return `
            <div class="pp-rec${podCls}" style="cursor:pointer;" onclick="showAdminHistoryDetail('${escapeAttr(rec.tournamentId || '')}','${escapeAttr(rec.tournamentName || '')}','${escapeAttr(rec.date || '')}')" title="点击查看比赛详情">
              <div class="pp-rec-left">
                <div class="pp-rec-name ${posCls}">${escapeHtml(rec.tournamentName)}<span class="pp-rec-more">详情 ›</span></div>
                <div class="pp-rec-sub">${new Date(rec.date).toLocaleDateString('zh-CN')} · ${rec.totalPlayers} 人参赛${farmTag}</div>
                <div class="pp-rec-time">${rec.startedAt ? '开始：' + new Date(rec.startedAt).toLocaleString('zh-CN') : '开始：-'}${rec.finishedAt ? ' · 结束：' + new Date(rec.finishedAt).toLocaleString('zh-CN') : ''}</div>
              </div>
              <div class="pp-rec-right">
                ${posBadge}
                ${reward ? `<div class="pp-rec-reward">${reward}</div>` : ''}
              </div>
            </div>`;
          }).join('') + `</div>`
      }
      `,
      footer: `<button class="btn" onclick="closeModal()">关闭</button>`,
    });
    return u.id || null;
  } catch (e) {
    showToast('档案渲染失败：' + (e.message || '网络异常'));
    return null;
  }
}

// 管理后台段位说明弹窗
async function showAdminTierGuide() {
  try {
    const data = await adminApi('/api/tiers');
    const tiers = data.tiers || [];
    if (!tiers.length) return showToast('无法加载段位说明', 'error');
    const rows = tiers.map(t => `
      <tr>
        <td style="font-size:24px;">${t.icon}</td>
        <td><span class="badge" style="color:${t.color};border:1px solid ${t.color};">${t.name}</span></td>
        <td><strong>${t.range}</strong></td>
        <td style="color:var(--color-text-dim);">${t.desc}</td>
      </tr>`).join('');
    showModal({
      title: '段位说明',
      body: `
        <div style="font-size:13px;color:var(--color-text-dim);margin-bottom:12px;line-height:1.8;">
          段位由<strong style="color:var(--color-gold);">本赛季积分</strong>决定（进圈名次获得积分，详见每场比赛的奖励圈设置），<strong>每个赛季重新评级</strong>（榜单排名「全部年份」时按累计积分）。
          按垂钓境界划分：<strong>鱼 → 钓手 → 渔魁 → 钓尽沧海</strong>。
        </div>
        <table class="data-table">
          <thead><tr><th>图标</th><th>段位</th><th>所需积分</th><th>释义</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>`,
      footer: `<button class="btn" onclick="closeModal()">关闭</button>`,
    });
  } catch (e) {
    showToast('加载段位说明失败：' + (e.message || '网络异常'));
  }
}

// 操作日志 =======
let oplogFilter = { action: '', admin: '', page: 1 };
// 赛事统计页（仅统计展示：冠军 / 进圈名次人员） =======
const STAT_STATUS_LABEL = { pending: '待开始', running: '进行中', paused: '已暂停', finished: '已结束' };
let statsFilterKeyword = '';
// 赛事统计·选手战绩排行：只统计已结束赛事；范围随年份/赛季筛选（默认最新赛季，「全部年份」=累计），与服务器结算口径一致
let statsViewMode = 'career';   // 'career' 选手战绩排行 | 'single' 单场统计

// 构建「选手战绩排行」整块 HTML（服务器线上账号权威 + 本机本地会员/手动选手补录，按冠军次数排名）
async function buildCareerBoardHtml() {
  try {
    // —— ① 服务器权威数据（线上账号：战绩来自结算，资产实时；按所选赛季过滤，'__all__' = 终身累计） ——
    let srv = [];
    try { const d = await adminApi('/api/rankings?season=' + encodeURIComponent(_statsSeason || '__all__')); srv = d.rankings || []; } catch (e) { /* 服务器不可达：仅本机兜底 */ }
    const srvAcc = {}; srv.forEach(u => { srvAcc['srv:' + u.id] = u; });
    const members = Store.getMembers();
    const localAcc = {}; members.forEach(m => { localAcc['local:' + m.id] = m; });

    const mk = (key, base) => Object.assign({
      key, name: '', phone: '', memberNo: 0, tickets: 0, monthly: 0, champion: 0, kind: 'anon',
      participations: 0, cashes: 0, wins: 0, runnerUps: 0, thirds: 0, bestPosition: null,
      totalTickets: 0, totalMonthly: 0, totalPoints: 0, totalRebuys: 0, totalAddons: 0, latestDate: '',
    }, base);
    const rows = new Map();
    const put = (k, e) => { if (!rows.has(k)) rows.set(k, e); };
    srv.forEach(u => {
      put('srv:' + u.id, mk('srv:' + u.id, {
        name: u.nickname || '-', phone: u.phone || '', memberNo: u.memberNo || 0,
        tickets: u.tickets || 0, monthly: u.monthlyTickets || 0, champion: u.championCards || 0, kind: 'srv',
        participations: u.participations, cashes: u.cashes, wins: u.wins, runnerUps: u.runnerUps,
        thirds: u.thirds, bestPosition: u.bestPosition || null,
        totalTickets: u.totalTickets || 0, totalMonthly: u.totalMonthly || 0, totalPoints: u.totalPoints || 0,
        totalRebuys: u.totalRebuys || 0, totalAddons: u.totalAddons || 0,
        latestDate: u.latestDate || '',
      }));
    });

    // —— ② 本机补录：只统计「没有服务器账号」的本地会员与手动添加选手 ——
    const srvPhones = new Set(srv.map(u => String(u.phone || '').trim()).filter(Boolean));
    const srvNames = new Set(srv.map(u => String(u.nickname || '').toLowerCase()).filter(Boolean));
    const resolveKey = (p) => {
      if (p.memberId) {
        if (srvAcc['srv:' + p.memberId]) return null;           // 线上账号：服务器权威，跳过避免双计
        if (localAcc['local:' + p.memberId]) return 'local:' + p.memberId;
      }
      const ph = String(p.phone || '').trim();
      if (ph) {
        if (srvPhones.has(ph)) return null;
        const lm = members.find(m => String(m.phone || '').trim() === ph);
        if (lm) return 'local:' + lm.id;
      }
      const nm = String(p.name || '').trim();
      if (nm && srvNames.has(nm.toLowerCase())) return null;
      if (nm) {
        const lm = members.find(m => String(m.name || '').toLowerCase() === nm.toLowerCase() || String(m.nickname || '').toLowerCase() === nm.toLowerCase());
        if (lm) return 'local:' + lm.id;
      }
      return 'anon:' + (ph || nm || p.id || '?');
    };

    // 只统计已结束比赛：比赛未结束（待开始 / 进行中 / 已暂停）不产生任何战绩；再按所选赛季过滤（归属口径与服务器打标一致）
    const finished = Store.getAllTournaments().filter(t => t.status === 'finished')
      .filter(t => _statsSeason === '__all__' || _statsTournamentSeasonId(t) === _statsSeason);
    for (const t of finished) {
      const standings = Store.getFinalStandings(t.id);
      if (!standings.length) continue;
      const payoutPlaces = t.payoutPlaces || 0;
      const dateStr = t.finishedAt || t.startedAt || t.createdAt || '';
      for (const p of standings) {
        const key = resolveKey(p);
        if (!key) continue;
        let e = rows.get(key);
        if (!e) {
          const lm = key.startsWith('local:') ? localAcc[key] : null;
          e = mk(key, {
            name: lm ? (lm.name || lm.nickname) : p.name || '',
            phone: lm ? (lm.phone || '') : (p.phone || ''),
            memberNo: lm ? (lm.memberNo || 0) : 0,
            tickets: lm ? (lm.tickets || 0) : 0,
            monthly: lm ? (lm.monthlyTickets || 0) : 0,
            champion: lm ? (lm.championCards || 0) : 0,
            kind: key.startsWith('local:') ? 'local' : 'anon',
          });
          rows.set(key, e);
        }
        e.participations += 1;
        if (p.position === 1) e.wins += 1; else if (p.position === 2) e.runnerUps += 1; else if (p.position === 3) e.thirds += 1;
        if (e.bestPosition === null || p.position < e.bestPosition) e.bestPosition = p.position;
        const rw = Store.computePlayerReward(t, p.position);
        const inMoney = rw.inPayout || (payoutPlaces > 0 && p.position <= payoutPlaces);
        if (inMoney) e.cashes += 1;
        e.totalTickets += rw.tickets || 0;
        e.totalMonthly += rw.monthly || 0;
        e.totalPoints += rw.points || 0;
        e.totalRebuys += p.rebuyCount || 0;
        e.totalAddons += p.addonCount || 0;
        if (dateStr && dateStr > e.latestDate) e.latestDate = dateStr;
      }
    }

    const list = [...rows.values()].map(a => {
      a.cashRate = a.participations > 0 ? Math.round((a.cashes / a.participations) * 100) : 0;
      return a;
    });
    // 排名：按冠军次数（并列依次比 亚军→季军→进圈→奖励积分）
    list.sort((x, y) =>
      (y.wins - x.wins) || (y.runnerUps - x.runnerUps) || (y.thirds - x.thirds) ||
      (y.cashes - x.cashes) || (y.totalPoints - x.totalPoints) || String(x.name).localeCompare(String(y.name), 'zh'));

    if (list.length === 0) {
      const emptyName = _statsSeason === '__all__' ? '暂无战绩数据' : '「' + escapeHtml(_statsSeasonName()) + '」暂无战绩数据';
      return `<div class="empty-state" style="padding:26px;"><div class="icon">&#127941;</div><div>${emptyName}</div>
        <div style="font-size:12px;color:var(--color-text-dim);">只有比赛<b>结束结算后</b>才会进入排行；进行中 / 未开始的比赛不产生战绩。可切换上方年份 / 赛季（「全部年份」为全部赛事累计），或切到「单场明细」查看未结束比赛的名单。</div></div>`;
    }
    // 口径前缀：全部赛事累计 →「累计 / 总」；选具体赛季 →「赛季」
    const pfx = _statsSeason === '__all__' ? '累计' : '赛季';
    const colPfx = _statsSeason === '__all__' ? '总' : '赛季';
    const sumK = (f) => list.reduce((s, a) => s + f(a), 0);
    const summary = [
      ['选手总数', list.length],
      [pfx + '参赛', sumK(a => a.participations)],
      [pfx + '进圈', sumK(a => a.cashes)],
      ['冠军人次', sumK(a => a.wins)],
      ['亚军人次', sumK(a => a.runnerUps)],
      ['季军人次', sumK(a => a.thirds)],
      [pfx + '奖励门票', sumK(a => a.totalTickets)],
      [pfx + '奖励月票', sumK(a => a.totalMonthly)],
      [pfx + '奖励积分', sumK(a => a.totalPoints)],
    ].map(([k, v]) => `<div class="stats-sum-chip"><span>${k}</span><strong>${typeof v === 'number' ? v.toLocaleString('zh-CN') : v}</strong></div>`).join('');

    const medal = (i) => i === 0 ? '🥇' : i === 1 ? '🥈' : i === 2 ? '🥉' : '';
    const openProfile = (a) => a.kind === 'srv'
      ? `showAdminPlayerProfile('${(srvAcc[a.key] || {}).id}')`
      : (a.kind === 'local' ? `showLocalMemberStats('${(localAcc[a.key] || {}).id}')` : '');
    let rowsHtml = '';
    list.forEach((a, i) => {
      const cls = a.kind === 'anon' ? 'opacity:.72;' : '';
      // 资产/奖励数字：账号（线上/本地会员）显示真实数值（0 也是有效值）；未关联账号的手动选手显示 "-"
      const num = (v) => a.kind === 'anon' ? '-' : (Number(v) || 0);
      rowsHtml += `
        <tr style="${cls}${openProfile(a) ? 'cursor:pointer;' : ''}"${openProfile(a) ? ` onclick="${openProfile(a)}"` : ''}>
          <td><strong>${medal(i)} ${i + 1}</strong></td>
          <td style="color:var(--color-text-dim);white-space:nowrap;">${a.memberNo ? '#' + String(a.memberNo).padStart(7, '0') : '<span style="color:var(--color-text-dim);">-</span>'}</td>
          <td>
            <strong>${escapeHtml(a.name)}</strong>
            ${a.phone ? `<div style="font-size:11px;color:var(--color-text-dim);margin-top:1px;">${escapeHtml(a.phone)}</div>` : ''}
            ${a.kind === 'anon' ? '<div style="font-size:10px;color:var(--color-text-dim);">手动添加（未关联账号）</div>' : ''}
          </td>
          <td class="t-num">${a.participations}</td>
          <td class="t-num">${a.cashes}</td>
          <td class="t-num">${a.cashRate}%</td>
          <td class="t-num"><strong style="color:var(--color-gold);">${a.wins}</strong></td>
          <td class="t-num">${a.runnerUps}</td>
          <td class="t-num">${a.thirds}</td>
          <td class="t-num">${a.bestPosition ? '第' + a.bestPosition + '名' : '-'}</td>
          <td class="t-num">${num(a.totalTickets)}</td>
          <td class="t-num">${num(a.totalMonthly)}</td>
          <td class="t-num">${num(a.totalPoints)}</td>
          <td class="t-num">${num(a.tickets)}</td>
          <td class="t-num">${num(a.monthly)}</td>
          <td class="t-num">${num(a.champion)}</td>
          <td style="color:var(--color-text-dim);white-space:nowrap;">${a.latestDate ? new Date(a.latestDate).toLocaleDateString('zh-CN') : '-'}</td>
        </tr>`;
    });

    return `
      <div class="control-panel" style="margin-top:14px;padding:12px 20px;">
        <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;">
          <div>
            <div style="font-size: 15px; font-weight: 600;">🏆 选手战绩排行（${escapeHtml(_statsSeasonName())} · 按冠军次数排名）
              <span style="color: var(--color-text-dim); font-weight: 400;">（共 ${list.length} 人）</span></div>
            <div style="font-size:12px;color:var(--color-text-dim);margin-top:4px;">统计范围随上方<b>年份 / 赛季</b>筛选（默认<b>最新赛季</b>，选「全部年份」为全部赛事累计；分赛季积分排名请看左侧「榜单排名」页）。默认按<b>冠军次数</b>排名（并列依次比 亚军 → 季军 → 进圈 → 奖励积分）。仅统计<b>比赛已结束结算</b>的赛事：参赛/进圈/进圈率/冠亚季军/最佳名次/奖励均取结算后的最终名次；剩余门票/月票/冠军卡为该选手账号的<b>实时余额</b>。线上账号行点击可查档案，本地会员行点击可看战绩。</div>
          </div>
          ${isSuperAdminMe() ? '<button class="btn btn-sm btn-primary" onclick="exportCareerStatsCSV()">&#11015; 导出排行 CSV</button>' : ''}
        </div>
      </div>
      <div class="control-panel" style="margin-top:14px;padding:12px 20px;">
        <div style="display:flex;flex-wrap:wrap;gap:8px 14px;">${summary}</div>
      </div>
      <div class="control-panel" style="margin-top:14px;padding:0 20px;">
        <div class="table-scroll">
        <table class="data-table sticky-first" id="careerTable">
          <thead>
            <tr>
              <th>排名</th><th>编号</th><th>昵称</th><th class="t-num">${colPfx}参赛</th><th class="t-num">${colPfx}进圈</th><th class="t-num">进圈率</th><th class="t-num">${colPfx}冠军</th><th class="t-num">${colPfx}亚军</th><th class="t-num">${colPfx}季军</th><th class="t-num">最佳名次</th><th class="t-num">奖励门票</th><th class="t-num">奖励月票</th><th class="t-num">奖励积分</th><th class="t-num">剩余门票</th><th class="t-num">剩余月票</th><th class="t-num">剩余冠军卡</th><th>最近参赛</th>
            </tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
        </table>
        </div>
      </div>`;
  } catch (e) {
    return `<div class="empty-state" style="padding:26px;"><div class="icon">&#128679;</div><div>加载失败：${escapeHtml(e.message || '网络异常')}</div></div>`;
  }
}

async function renderCareerStatsBody() {
  const body = document.getElementById('statsBody');
  if (!body) return;
  body.innerHTML = `<div class="empty-state" style="padding:30px;"><div class="icon">&#128200;</div><div>正在汇总已结束比赛的战绩…</div></div>`;
  body.innerHTML = await buildCareerBoardHtml();
}

// 战绩排行 CSV：基于当前已渲染表格导出（表头 + 行文本），超管可用
function exportCareerStatsCSV() {
  if (!isSuperAdminMe()) { showToast('仅超级管理员可导出排行', 'warning'); return; }
  const table = document.getElementById('careerTable');
  if (!table) { showToast('排行榜尚未加载完成，请稍候再导出', 'warning'); return; }
  const esc = (v) => { const s = String(v === null || v === undefined ? '' : v); return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  const rows = [];
  const headCells = table.querySelectorAll('thead th');
  rows.push(Array.from(headCells).map(th => esc(th.textContent.trim())).join(','));
  table.querySelectorAll('tbody tr').forEach(tr => {
    rows.push(Array.from(tr.cells).map(td => esc(td.textContent.trim())).join(','));
  });
  const blob = new Blob(['\ufeff' + rows.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `选手战绩排行_${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
  showToast('战绩排行已导出', 'success');
}


// 赛季筛选（赛事统计）：默认「最新赛季」；'__all__' = 全部赛事累计。比赛按结束时间归属赛季，
// 与服务器结算打标同口径（Store.resolveSeasonByDate 与 server 同函数体）。
let _statsSeasons = [];
let _statsDefaultSeasonId = '';
let _statsSeasonsReady = false;
let _statsSeasonInit = false;
let _statsYear = 'all';       // 当前选中年份；'all' = 全部年份（仅全部累计）
let _statsSeason = '__all__'; // 当前选中赛季 id；'__all__' = 全部赛事累计

async function ensureStatsSeasons() {
  if (_statsSeasonsReady) return;
  try {
    const sd = await adminApi('/api/admin/seasons');
    _statsSeasons = sd.seasons || [];
    _statsDefaultSeasonId = sd.defaultSeasonId || '';
  } catch (e) { _statsSeasons = []; _statsDefaultSeasonId = ''; }
  _statsSeasonsReady = true;
  // 首次进入 → 默认「最新赛季」（无赛季则全部赛事累计）
  if (!_statsSeasonInit) {
    _statsSeasonInit = true;
    const latest = _latestSeason(_statsSeasons, _statsDefaultSeasonId);
    _statsYear = latest ? _seasonYearOf(latest) : 'all';
    _statsSeason = latest ? latest.id : '__all__';
  }
  // 选中赛季已失效（被删除）→ 回到最新赛季
  if (_statsSeason !== '__all__' && !_statsSeasons.some(s => s.id === _statsSeason)) {
    const latest = _latestSeason(_statsSeasons, _statsDefaultSeasonId);
    _statsSeason = latest ? latest.id : '__all__';
    _statsYear = latest ? _seasonYearOf(latest) : 'all';
  }
}

function _statsSeasonName() {
  if (_statsSeason === '__all__') return '全部赛事';
  const s = (_statsSeasons || []).find(x => x.id === _statsSeason);
  return (s && s.name) || '所选赛季';
}

// 比赛归属赛季（优先结束时间，缺省依次回退开赛 / 创建时间；与服务器打标口径一致）
function _statsTournamentSeasonId(t) {
  return Store.resolveSeasonByDate(t.finishedAt || t.startedAt || t.createdAt, _statsSeasons, _statsDefaultSeasonId);
}

// 年份 / 赛季下拉（与榜单排名页同构：选「全部年份」→ 全部赛事累计）
function _statsSeasonSelectorHtml() {
  const years = Array.from(new Set((_statsSeasons || []).map(_seasonYearOf).filter(Boolean)))
    .sort((a, b) => Number(b) - Number(a));
  let yearOpts = years.map(y => `<option value="${y}"${String(_statsYear) === y ? ' selected' : ''}>${y} 年</option>`).join('');
  yearOpts += `<option value="all"${_statsYear === 'all' ? ' selected' : ''}>全部年份</option>`;
  let seasonOpts;
  if (_statsYear === 'all' || !(_statsSeasons || []).length) {
    seasonOpts = `<option value="__all__"${_statsSeason === '__all__' ? ' selected' : ''}>全部 · 累计</option>`;
  } else {
    const opts = _statsSeasons.filter(s => _seasonYearOf(s) === String(_statsYear))
      .sort((a, b) => new Date(b.startAt) - new Date(a.startAt));
    seasonOpts = opts.map(s => `<option value="${escapeAttr(s.id)}"${_statsSeason === s.id ? ' selected' : ''}>${escapeHtml(s.name)}${adminSeasonStatusLabel(s)}</option>`).join('');
    if (!seasonOpts) seasonOpts = `<option value="__all__"${_statsSeason === '__all__' ? ' selected' : ''}>全部 · 累计</option>`;
  }
  return `
    <span style="flex:1;"></span>
    <span style="font-size:13px;color:var(--color-text-dim);">年份</span>
    <select class="input" style="width:auto;" onchange="onStatsYearChange(this.value)">${yearOpts}</select>
    <span style="font-size:13px;color:var(--color-text-dim);">赛季</span>
    <select class="input" style="width:auto;min-width:170px;" onchange="onStatsSeasonChange(this.value)">${seasonOpts}</select>
    <span style="font-size:12px;color:var(--color-text-dim);">默认统计最新赛季；「全部年份」为全部赛事累计。</span>`;
}

// 年份切换：默认选中该年最新赛季；选「全部年份」→ 全部赛事累计
function onStatsYearChange(year) {
  _statsYear = year;
  if (year === 'all') {
    _statsSeason = '__all__';
  } else {
    const list = _statsSeasons.filter(s => _seasonYearOf(s) === String(year))
      .sort((a, b) => new Date(b.startAt) - new Date(a.startAt));
    _statsSeason = list.length ? list[0].id : '__all__';
  }
  renderTournamentStats(document.getElementById('headerActions'), document.getElementById('mainBody'));
}
function onStatsSeasonChange(v) {
  _statsSeason = v;
  renderTournamentStats(document.getElementById('headerActions'), document.getElementById('mainBody'));
}
// 空态一键回到「全部赛事累计」
function onStatsViewAll() {
  _statsYear = 'all';
  _statsSeason = '__all__';
  renderTournamentStats(document.getElementById('headerActions'), document.getElementById('mainBody'));
}

async function renderTournamentStats(headerActions, mainBody) {
  await ensureStatsSeasons();
  const allList = Store.getAllTournaments().slice().sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
  // 赛季范围：'__all__' = 全部赛事；其余按比赛结束时间归属赛季（与服务器结算打标同口径）
  const list = _statsSeason === '__all__' ? allList : allList.filter(t => _statsTournamentSeasonId(t) === _statsSeason);
  if (!list.length) {
    mainBody.innerHTML = `<div class="empty-state"><div class="icon">&#128200;</div><div>「${escapeHtml(_statsSeasonName())}」暂无赛事数据</div>
      <div style="font-size:12px;color:var(--color-text-dim);">可切换上方年份 / 赛季，或选「全部年份」查看全部赛事累计</div>
      <div style="margin-top:10px;"><button class="btn btn-sm btn-primary" onclick="onStatsViewAll()">查看全部赛事统计</button></div></div>`;
    return;
  }
  headerActions.innerHTML = `${isSuperAdminMe() ? '<button class="btn btn-sm btn-primary" onclick="exportTournamentStatsCSV()">&#11015; 导出统计 CSV</button>' : ''} <button class="btn btn-sm" onclick="renderTournamentStats(document.getElementById('headerActions'), document.getElementById('mainBody'))">&#8635; 刷新</button>`;
  const types = Array.from(new Set(list.map(t => t.type || 'daily')));
  const typeOptions = ['<option value="">全部类型</option>']
    .concat(types.map(t => `<option value="${escapeAttr(t)}">${escapeHtml(ADMIN_TOURNAMENT_TYPE_LABELS[t] || t)}</option>`)).join('');
  const statusOptions = ['', 'pending', 'running', 'paused', 'finished']
    .map(s => `<option value="${s}"${(statsFilterKeyword.startsWith('status:') ? statsFilterKeyword.slice(7) : '') === s ? ' selected' : ''}>${s ? (STAT_STATUS_LABEL[s] || s) : '全部状态'}</option>`).join('');
  // 实时过滤：按名称/类型/状态同时筛
  const kw = (statsFilterKeyword || '').trim();
  const statusKw = kw.startsWith('status:') ? kw.slice(7) : '';
  const typeKw = kw.startsWith('type:') ? kw.slice(5) : '';
  const textKw = (!kw.startsWith('status:') && !kw.startsWith('type:')) ? kw.toLowerCase() : '';
  const filtered = list.filter(t => {
    if (statusKw && t.status !== statusKw) return false;
    if (typeKw && (t.type || '') !== typeKw) return false;
    if (textKw) {
      const nameMatch = (t.name || '').toLowerCase().includes(textKw);
      const typeLabel = (ADMIN_TOURNAMENT_TYPE_LABELS[t.type] || '').toLowerCase();
      const statusLabel = (STAT_STATUS_LABEL[t.status] || '').toLowerCase();
      if (!nameMatch && !typeLabel.includes(textKw) && !statusLabel.includes(textKw)) return false;
    }
    return true;
  });
  const options = filtered.map(t => `<option value="${t.id}">${escapeHtml(t.name)}（${ADMIN_TOURNAMENT_TYPE_LABELS[t.type] || '日赛'} · ${STAT_STATUS_LABEL[t.status] || t.status}）</option>`).join('');
  const tabBtn = (mode, label) =>
    `<button class="btn btn-sm ${statsViewMode === mode ? 'btn-primary' : ''}" onclick="statsViewMode='${mode}';renderTournamentStats(document.getElementById('headerActions'), document.getElementById('mainBody'))">${label}</button>`;
  mainBody.innerHTML = `
    <div class="control-panel" style="padding:12px 20px;">
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
        <strong style="font-size:15px;">赛事统计</strong>
        ${tabBtn('career', '🏆 选手战绩排行')}
        ${tabBtn('single', '📊 单场明细统计')}
        <span style="font-size:12px;color:var(--color-text-dim);">${_statsSeason === '__all__' ? '共 ' + list.length + ' 场比赛' : escapeHtml(_statsSeasonName()) + ' · 共 ' + list.length + ' 场比赛'}</span>
        ${_statsSeasonSelectorHtml()}
      </div>
    </div>
    ${statsViewMode === 'career' ? careerFilterHtml() : singleFilterHtml(list, filtered, typeOptions, statusOptions, options, kw)}
    <div id="statsBody"></div>`;
  if (statsViewMode === 'career') renderCareerStatsBody();
  else renderTournamentStatsBody();
}

// 选手战绩排行筛选条（排行内置搜索/排序/导出，这里仅占位保持结构一致）
function careerFilterHtml() { return ''; }

// 单场统计筛选条
function singleFilterHtml(list, filtered, typeOptions, statusOptions, options, kw) {
  return `
    <div class="control-panel" style="padding:14px 20px;">
      <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;">
        <strong style="font-size:15px;">单场明细</strong>
        <input class="input" id="statsSearchInput" style="flex:1;min-width:240px;" placeholder="🔍 快速搜索：比赛名称 / 类型 / 状态（如：日赛、已结束）" value="${escapeAttr((!kw.startsWith('status:') && !kw.startsWith('type:')) ? kw : '')}" oninput="statsFilterKeyword=this.value;renderTournamentStats(document.getElementById('headerActions'), document.getElementById('mainBody'))">
        <select class="input" style="min-width:140px;" onchange="statsFilterKeyword='type:'+this.value;renderTournamentStats(document.getElementById('headerActions'), document.getElementById('mainBody'))">${typeOptions}</select>
        <select class="input" style="min-width:140px;" onchange="statsFilterKeyword='status:'+this.value;renderTournamentStats(document.getElementById('headerActions'), document.getElementById('mainBody'))">${statusOptions}</select>
        ${kw ? `<button class="btn btn-sm" onclick="statsFilterKeyword='';renderTournamentStats(document.getElementById('headerActions'), document.getElementById('mainBody'))">清除筛选</button>` : ''}
        <span style="font-size:12px;color:var(--color-text-dim);">${filtered.length} / ${list.length} 场</span>
      </div>
      ${filtered.length === 0
        ? `<div style="margin-top:10px;font-size:12px;color:var(--color-text-dim);">无匹配赛事，可调整关键词或清除筛选</div>`
        : `<div style="margin-top:10px;display:flex;gap:10px;align-items:center;">
            <select class="input" style="min-width:300px;" id="statsTournamentSel" onchange="renderTournamentStatsBody()">${options}</select>
            <span style="font-size:12px;color:var(--color-text-dim);">仅统计展示 · 冠军 / 进圈名次人员</span>
          </div>`}
    </div>`;
}
function renderTournamentStatsBody() {
  const body = document.getElementById('statsBody');
  const sel = document.getElementById('statsTournamentSel');
  if (!body) return;
  if (!sel) { body.innerHTML = '<div class="empty-state">暂无可显示的赛事（请调整搜索条件）</div>'; return; }
  const t = Store.getTournament(sel.value);
  if (!t) { body.innerHTML = '<div class="empty-state">赛事不存在</div>'; return; }
  const standings = Store.getFinalStandings(t.id);
  const payoutPlaces = t.payoutPlaces || 0;
  const champ = standings.find(p => p.position === 1);
  const inCircle = standings.filter(p => {
    const rw = Store.computePlayerReward(t, p.position);
    return (payoutPlaces && p.position <= payoutPlaces) || rw.inPayout;
  });
  const sumF = (k) => inCircle.reduce((acc, p) => acc + (Store.computePlayerReward(t, p.position)[k] || 0), 0);
  const totalTickets = sumF('tickets'), totalMonthly = sumF('monthly'), totalPoints = sumF('points');
  const customCount = inCircle.filter(p => (Store.computePlayerReward(t, p.position).custom || []).some(v => v)).length;
  const isDaily = t.type === 'daily';
  const isChampionTournament = t.type === 'champion';
  let rows = '';
  if (!inCircle.length) {
    rows = '<tr><td colspan="8" style="text-align:center;color:var(--color-text-dim);padding:20px;">该赛事暂未产生进圈名次（无奖励圈配置或未结束）</td></tr>';
  } else {
    for (const p of inCircle) {
      const rw = Store.computePlayerReward(t, p.position);
      const custom = (rw.custom || []).filter(v => v).join('、') || '-';
      const isChamp = p.position === 1;
      const championCardTag = (isChamp && isDaily) ? ' <span class="badge badge-running" title="日常赛冠军自动获得 1 张冠军卡">🏆 +1 冠军卡</span>' : (isChamp && isChampionTournament) ? ' <span class="badge badge-pending" title="冠军赛冠军">🏆 冠军赛冠军</span>' : '';
      rows += `
        <tr style="${isChamp ? 'background:rgba(212,175,55,.12);' : ''}">
          <td><strong>${p.position}</strong>${isChamp ? ' <span class="badge badge-playing">冠军</span>' : ''}${championCardTag}</td>
          <td><strong>${escapeHtml(p.name)}</strong></td>
          <td style="color:var(--color-text-dim);">${escapeHtml(p.phone || '-')}</td>
          <td>${rw.tickets || 0} 张</td>
          <td>${rw.monthly || 0} 张</td>
          <td>${rw.points || 0}</td>
          <td>${escapeHtml(custom)}</td>
          <td>${isChamp ? '<span class="badge" style="color:#FF8F00;border:1px solid #FF8F00;">🏆</span>' : '-'}</td>
        </tr>`;
    }
  }
  body.innerHTML = `
    <div class="control-panel" style="margin-top:14px;padding:14px 20px;">
      <div style="font-size:14px;font-weight:600;margin-bottom:10px;">${escapeHtml(t.name)} · ${ADMIN_TOURNAMENT_TYPE_LABELS[t.type] || '日赛'} · ${STAT_STATUS_LABEL[t.status] || t.status}
        <span style="color:var(--color-text-dim);font-weight:400;">（${standings.length} 人参赛 · 进圈 ${inCircle.length} 人）</span></div>
      <div style="display:flex;gap:18px;flex-wrap:wrap;font-size:13px;margin-bottom:12px;color:var(--color-text-dim);">
        <span>冠军：<strong style="color:var(--color-gold);">${champ ? escapeHtml(champ.name) : '-'}</strong></span>
        ${isDaily && champ ? '<span>🏆 日常赛冠军奖励：<strong style="color:#FF8F00;">+1 冠军卡</strong></span>' : ''}
        ${isChampionTournament ? '<span>⚠️ 冠军赛：报名需消耗 报名门票 + 1 张冠军卡（退赛在开赛前全额返还）</span>' : ''}
        <span>进圈总奖励门票：<strong style="color:var(--color-green);">${totalTickets} 张</strong></span>
        <span>月票：<strong>${totalMonthly} 张</strong></span>
        <span>积分：<strong>${totalPoints}</strong></span>
        ${customCount ? `<span>自定义奖励：${customCount} 人</span>` : ''}
      </div>
      <div class="table-scroll"><table class="data-table">
        <thead><tr><th>名次</th><th>昵称</th><th>手机号</th><th>奖励门票</th><th>月票</th><th>积分</th><th>自定义奖励</th><th>冠军卡</th></tr></thead>
        <tbody>${rows}</tbody>
      </table></div>
    </div>`;
}
function exportTournamentStatsCSV() {
  if (!isSuperAdminMe()) { showToast('仅超级管理员可导出统计', 'warning'); return; }
  const sel = document.getElementById('statsTournamentSel');
  if (!sel) return;
  const t = Store.getTournament(sel.value);
  if (!t) return showToast('赛事不存在', 'error');
  const standings = Store.getFinalStandings(t.id);
  const payoutPlaces = t.payoutPlaces || 0;
  const inCircle = standings.filter(p => { const rw = Store.computePlayerReward(t, p.position); return (payoutPlaces && p.position <= payoutPlaces) || rw.inPayout; });
  const esc = (v) => { const z = v === null || v === undefined ? '' : String(v); return /[",\n]/.test(z) ? '"' + z.replace(/"/g, '""') + '"' : z; };
  const isDaily = t.type === 'daily';
  const isChampion = t.type === 'champion';
  const champTag = isDaily ? '日常赛冠军自动获得 1 张冠军卡' : (isChampion ? '冠军赛（报名需门票+1 张冠军卡，退赛返还）' : '');
  const rows = [['名次', '昵称', '手机号', '奖励门票', '月票', '积分', '自定义奖励', '冠军卡奖励']];
  for (const p of inCircle) {
    const rw = Store.computePlayerReward(t, p.position);
    let championAward = '';
    if (p.position === 1) {
      if (isDaily) championAward = '+1 冠军卡';
      else if (isChampion) championAward = '冠军赛冠军';
      else championAward = '无';
    }
    rows.push([p.position, p.name, p.phone || '', rw.tickets || 0, rw.monthly || 0, rw.points || 0, (rw.custom || []).filter(v => v).join('、'), championAward]);
  }
  if (champTag) rows.push([champTag, '', '', '', '', '', '', '']);
  const csv = rows.map(r => r.map(esc).join(',')).join('\r\n');
  const blob = new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `赛事统计_${t.name}_${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(url);
  showToast('统计报表已导出', 'success');
}

// 全局流水（仅超级管理员，会员管理「最近流水」迁移至此） =======
const GLOBAL_TX_LABELS = {
  recharge: '充值', ticket_exchange: '余额兑换门票', ticket_use: '使用门票', ticket_refund: '返还门票',
  ticket_issue: '发门票', ticket_deduct: '扣门票', ticket_award: '奖励门票',
  monthly_ticket_issue: '发月票', monthly_ticket_deduct: '扣月票', monthly_ticket_use: '使用月票',
  monthly_ticket_refund: '返还月票', monthly_ticket_award: '奖励月票',
  signup: '报名', refund: '退赛退款', rebuy: 'Rebuy', addon: 'Addon',
  balance_refund: '余额退款', admin_grant: '管理员发放', admin_deduct: '管理员扣除',
  points_award: '奖励积分', champion_card_award: '冠军卡', champion_card_use: '使用冠军卡',
  champion_card_deduct: '扣冠军卡',
  invitation_issue: '邀请函', invitation_use: '使用邀请函', invitation_refund: '返还邀请函',
  // 分层资产：统一台账 / 后台调账 / 消费核销 / 周票（与 wechat-poker/utils/txlabels.js、server/report-tools.js 逐字一致）
  manual_adjust: '人工调账', consume: '消费核销', week_ticket_issue: '发周票', week_ticket_deduct: '扣周票',
};
function globalTxLabel(t) { return GLOBAL_TX_LABELS[t] || t || '-'; }
// 历史命名别名：全站流水类型标签统一指向 GLOBAL_TX_LABELS（同源，杜绝多处内联漂移）
const txTypeMap = GLOBAL_TX_LABELS;
const txTypeMap2 = GLOBAL_TX_LABELS;
const txTypeMap3 = GLOBAL_TX_LABELS;
let __txAllRows = [];
let __txTotal = 0;
let __txFin = null;
let __txRangeMode = 'all';
let __txRangeLabel = '全部';
let __txRangeFrom = '';
let __txRangeTo = '';
let __txOffline = false; // 服务器不可达（离线兜底）标记
let __txFilter = { kw: '', type: '', src: '' };
let __txStoreId = ''; // 全局流水页内门店筛选（超管可指定，留空=全部门店，符合「全局」语义；店长由服务端强制本店）
// 流水明细全量展示，不设条数上限
let __txHasMore = false;
// 全局流水门店筛选：超管选「全部门店」或指定门店后重新拉取；店长无切换权限（服务端强制本店）
function setTxStoreFilter(v) {
  __txStoreId = v || '';
  loadTransactionsView();
}

// 财务报表口径说明（页面展示 + CSV 导出页脚共用）
const TX_FINANCE_NOTES = [
  '· 变动额为“会员视角带符号值”：正 = 流入/获得（充值、奖励、发放、退返），负 = 流出/消耗（报名、Rebuy、Addon、兑换扣费、扣减）。',
  '· 余额收入 = 充值 + 退赛/余额退款等金额为正之和；余额支出 = 兑换门票、管理员扣减等金额为负之和的绝对值；净额 = 收入 − 支出。',
  '· 门票净变动 = (奖励门票 + 发放 + 返还 + 余额兑换) − (报名 + Rebuy + Addon + 扣票)；月票净变动 = (奖励 + 发放) − (使用 + 扣减)。',
  '· 冠军卡净变动 = (日常赛冠军奖励 + 管理员发放) − (冠军赛报名 + 扣减)；奖励积分 = 名次奖励积分合计（按 points 字段精确汇总）。',
  '· 邀请函只统计笔数：发放 − 撤回 = 现存邀请函；使用为报名核销笔数。',
];

// 将日期对象格式化为 YYYY-MM-DD（本地时区，避免 UTC 偏移串日）
function txDateStr(d) {
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
// 快捷区间：today / week(周一始) / month / quarter / year；返回 {from,to,label}
function txRangeOf(mode, now) {
  const d = now ? new Date(now) : new Date();
  const y = d.getFullYear();
  const pad = n => String(n).padStart(2, '0');
  const today = txDateStr(d);
  const month0 = d.getMonth();
  const firstOf = (yy, m0, dd) => new Date(yy, m0, dd);
  switch (mode) {
    case 'today': return { from: today, to: today, label: `今日（${today}）` };
    case 'week': {
      const mon = new Date(d); mon.setDate(d.getDate() - ((d.getDay() + 6) % 7));
      return { from: txDateStr(mon), to: today, label: `本周（${txDateStr(mon)} ～ ${today}）` };
    }
    case 'month': {
      const f = firstOf(y, month0, 1);
      return { from: txDateStr(f), to: today, label: `本月（${txDateStr(f)} ～ ${today}）` };
    }
    case 'quarter': {
      const q0 = Math.floor(month0 / 3) * 3;
      const f = firstOf(y, q0, 1);
      return { from: txDateStr(f), to: today, label: `本季度（${txDateStr(f)} ～ ${today}）` };
    }
    case 'year': {
      const f = firstOf(y, 0, 1);
      return { from: txDateStr(f), to: today, label: `本年（${txDateStr(f)} ～ ${today}）` };
    }
    case 'custom': return { from: '', to: '', label: '自定义' };
    default: return { from: '', to: '', label: '全部' };
  }
}
// 设置区间并重新加载（快捷按钮调用）
function setTxRange(mode) {
  if (mode === 'custom') {
    if (!__txRangeFrom && !__txRangeTo) {
      // 尚未选过日期时点「自定义」不生效，提示去选日期，避免误把全部当自定义
      showToast('请先选择起止日期', 'warning');
      const fEl = document.getElementById('tx_from'); if (fEl) fEl.focus();
      return;
    }
    // 已有日期：保留当前起止，仅把快捷胶囊切换为「自定义」并刷新
    __txRangeMode = 'custom';
    __txRangeLabel = (__txRangeFrom || '不限') + ' ～ ' + (__txRangeTo || '至今');
    document.querySelectorAll('.seg-btn').forEach(el => el.classList.toggle('active', el.dataset.mode === mode));
    loadTransactionsView();
    return;
  }
  const r = txRangeOf(mode);
  __txRangeMode = mode;
  __txRangeFrom = r.from;
  __txRangeTo = r.to;
  __txRangeLabel = r.label;
  const fEl = document.getElementById('tx_from'); if (fEl) fEl.value = r.from;
  const tEl = document.getElementById('tx_to'); if (tEl) tEl.value = r.to;
  document.querySelectorAll('.seg-btn').forEach(el => el.classList.toggle('active', el.dataset.mode === mode));
  loadTransactionsView();
}
function setTxRangeCustom() {
  const fEl = document.getElementById('tx_from'); const tEl = document.getElementById('tx_to');
  const from = (fEl && fEl.value) || '';
  const to = (tEl && tEl.value) || '';
  if (from && to && from > to) { showToast('开始日期不能晚于结束日期', 'warning'); return; }
  if (!from && !to) { showToast('请选择起止日期', 'warning'); return; }
  __txRangeMode = 'custom';
  __txRangeFrom = from;
  __txRangeTo = to;
  __txRangeLabel = (from || '不限') + ' ～ ' + (to || '至今');
  document.querySelectorAll('.seg-btn').forEach(el => el.classList.toggle('active', el.dataset.mode === 'custom'));
  loadTransactionsView();
}
function fmtMoney(n) { return (Math.round((n || 0) * 100) / 100).toLocaleString('zh-CN'); }
// 离线兜底：本地会员流水按同样科目口径汇总（与服务端 financialSummary 同构）
function clientTxFin(rows) {
  const s = { count: rows.length, balanceIn: 0, balanceOut: 0, balanceNet: 0, recharge: 0, ticketIn: 0, ticketOut: 0, ticketNet: 0, monthlyIn: 0, monthlyOut: 0, monthlyNet: 0, championIn: 0, championOut: 0, championNet: 0, points: 0, invitationIssue: 0, invitationUse: 0, invitationRefund: 0, groups: [] };
  const gm = new Map(); const gg = (lb) => { if (!gm.has(lb)) { const g = { label: lb, count: 0, tickets: 0, monthly: 0, champion: 0, points: 0, amount: 0 }; gm.set(lb, g); s.groups.push(g); } return gm.get(lb); };
  rows.forEach(r => {
    const t = String(r.type || ''); const ck = r.ticketCount || 0; const am = r.amount || 0; const pt = r.points || 0;
    const g = gg(r.typeLabel || globalTxLabel(t)); g.count++;
    if (am !== 0) g.amount += am;
    if (ck !== 0 && !t.startsWith('monthly') && !t.startsWith('champion') && !t.startsWith('invitation') && t !== 'points_award') g.tickets += ck;
    if (t.startsWith('monthly')) g.monthly += ck;
    if (t.startsWith('champion')) g.champion += ck;
    if (t === 'points_award') { g.points += pt; s.points += pt; }
    if (am !== 0) { if (am > 0) s.balanceIn += am; else s.balanceOut += -am; }
    if (t === 'recharge') s.recharge += am;
    if (ck !== 0) {
      if (t.startsWith('monthly')) { if (ck > 0) s.monthlyIn += ck; else s.monthlyOut += -ck; s.monthlyNet += ck; }
      else if (t.startsWith('champion')) { if (ck > 0) s.championIn += ck; else s.championOut += -ck; s.championNet += ck; }
      else if (!t.startsWith('invitation') && t !== 'points_award') { if (ck > 0) s.ticketIn += ck; else s.ticketOut += -ck; s.ticketNet += ck; }
    }
    if (t === 'invitation_issue') s.invitationIssue++; else if (t === 'invitation_use') s.invitationUse++; else if (t === 'invitation_refund') s.invitationRefund++;
  });
  s.balanceNet = Math.round((s.balanceIn - s.balanceOut) * 100) / 100;
  s.groups.sort((a, b) => (b.amount !== 0 || a.amount !== 0) ? Math.abs(b.amount) - Math.abs(a.amount) : b.count - a.count);

  // —— 收支渠道细分（与服务端 report-tools financialSummary 同口径，改一处须同步另一处） ——
  const channelSrc = rows;
  const AMT_IN = { recharge: '充值', admin_grant: '管理员发放', refund: '退赛退款', balance_refund: '余额退款' };
  const AMT_OUT = { admin_deduct: '管理员扣除', ticket_exchange: '余额兑换门票' };
  const TK_IN = { ticket_award: '奖励门票', ticket_issue: '管理员发放', ticket_refund: '返还门票', ticket_exchange: '余额兑换门票' };
  const TK_OUT = { signup: '报名', ticket_use: '报名', rebuy: 'Rebuy', addon: 'Addon', ticket_deduct: '扣门票' };
  const MO_IN = { monthly_ticket_award: '奖励月票', monthly_ticket_issue: '管理员发放', monthly_ticket_refund: '返还月票' };
  const MO_OUT = { monthly_ticket_use: '使用月票', monthly_ticket_deduct: '扣月票' };
  const CH_IN = { champion_card_award: '日常赛冠军奖励' };
  const CH_OUT = { champion_card_use: '冠军赛报名消耗', champion_card_deduct: '管理员扣减' };
  const INV = { invitation_issue: '发放', invitation_use: '报名核销', invitation_refund: '返还' };
  s.channels = [];
  const chFind = (asset, dir, label) => {
    for (let i = 0; i < s.channels.length; i++) {
      const e = s.channels[i];
      if (e.asset === asset && e.dir === dir && e.label === label) return e;
    }
    const e = { asset, dir, label, count: 0, qty: 0, amount: 0 };
    s.channels.push(e);
    return e;
  };
  for (const r of channelSrc) {
    const t = String(r.type || '');
    const ck = r.ticketCount || 0;
    const am = r.amount || 0;
    const pt = r.points || 0;
    if (am !== 0) {
      const dir = am > 0 ? 'in' : 'out';
      const mp = dir === 'in' ? AMT_IN : AMT_OUT;
      const e = chFind('money', dir, mp[t] || '其他');
      e.count++; e.amount += am;
    }
    const a = t.startsWith('monthly') ? 'monthly' : t.startsWith('champion') ? 'champion' : 'ticket';
    if (ck !== 0 && !t.startsWith('invitation') && t !== 'points_award') {
      const dir = ck > 0 ? 'in' : 'out';
      const mp = a === 'monthly' ? (dir === 'in' ? MO_IN : MO_OUT)
        : a === 'champion' ? (dir === 'in' ? CH_IN : CH_OUT)
        : (dir === 'in' ? TK_IN : TK_OUT);
      const e = chFind(a, dir, mp[t] || '其他');
      e.count++; e.qty += ck;
    }
    if (t === 'points_award' && pt) { const e = chFind('points', 'in', '名次奖励积分'); e.count++; e.qty += pt; }
    if (t.startsWith('invitation')) { const e = chFind('invitation', 'in', INV[t] || '记录'); e.count++; }
  }
  const CH_ORDER = { money: 0, ticket: 1, monthly: 2, champion: 3, points: 4, invitation: 5 };
  s.channels.sort((x, y) => (CH_ORDER[x.asset] - CH_ORDER[y.asset]) || (x.dir === y.dir ? 0 : (x.dir === 'in' ? -1 : 1)));

  return s;
}
function inTxRange(ts) {
  const t = new Date(ts).getTime(); if (isNaN(t)) return true;
  if (__txRangeFrom) { const f = new Date(__txRangeFrom + 'T00:00:00').getTime(); if (t < f) return false; }
  if (__txRangeTo) { const e = new Date(__txRangeTo + 'T23:59:59.999').getTime(); if (t > e) return false; }
  return true;
}

function renderTransactions(headerActions, mainBody, opts) {
  if (!isSuperAdminMe()) {
    headerActions.innerHTML = '';
    mainBody.innerHTML = `<div class="empty-state"><div class="icon">&#128274;</div><div class="title">仅超级管理员可查看全局流水</div><div>流水报表为全局敏感数据，普通管理员不可见</div></div>`;
    return;
  }
  headerActions.innerHTML = `
    <span id="txAutoBadge" style="font-size:12px;color:var(--color-text-dim);margin-right:6px;">&#128260; 实时同步中</span>
    <button class="btn btn-sm" onclick="loadTransactionsView()">&#8635; 刷新</button>`;
  mainBody.innerHTML = `<div class="empty-state"><div class="icon">&#128176;</div><div>加载中…</div></div>`;
  if (!__txRangeFrom && __txRangeMode === 'all') { const r = txRangeOf('all'); __txRangeLabel = r.label; }
  loadTransactionsView(opts);
  startTxAutoRefresh();
}

// 全局流水全页实时刷新：定时兜底 + WS 广播触发（见 scheduleFlowRefresh）+ 切回前台补刷。
// 刷新时保留用户当前视图状态（搜索框焦点/光标、明细滚动位置），因此不再因「正在输入」而跳过刷新，
// 统计数字始终是最新的。
let __txAutoTimer = null;
const TX_AUTO_MS = 10000;
function startTxAutoRefresh() {
  stopTxAutoRefresh();
  __txAutoTimer = setInterval(() => {
    if (currentPage !== 'transactions') { stopTxAutoRefresh(); return; }
    if (document.hidden) return; // 后台标签页不刷，切回时由 visibilitychange 立即补一次
    loadTransactionsView({ skipPush: true, keepView: true });
  }, TX_AUTO_MS);
  document.addEventListener('visibilitychange', onTxVisibilityChange);
}
function onTxVisibilityChange() {
  if (document.hidden || currentPage !== 'transactions') return;
  loadTransactionsView({ skipPush: true, keepView: true });
}
function stopTxAutoRefresh() {
  if (__txAutoTimer) { clearInterval(__txAutoTimer); __txAutoTimer = null; }
  document.removeEventListener('visibilitychange', onTxVisibilityChange);
}
// 页头徽标：只在「真的取到新数据」时更新（定时轮询没变化就不动，避免时间戳每 10 秒跳一次造成「一直在刷新」的错觉）
function markTxRefreshed() {
  const el = document.getElementById('txAutoBadge');
  if (!el) return;
  const t = new Date();
  const p = n => String(n).padStart(2, '0');
  el.textContent = `🔄 实时同步中 · 最近更新 ${p(t.getHours())}:${p(t.getMinutes())}:${p(t.getSeconds())}${__txOffline ? '（离线）' : ''}`;
}
// 自动刷新会重建整页 DOM：先记住焦点/光标/滚动位置与折叠面板展开状态，渲染后原样恢复
function captureTxViewState() {
  const ae = document.activeElement;
  const kw = document.getElementById('txSearchKw');
  const sc = document.querySelector('.tx-detail-scroll');
  return {
    focusId: (ae && ae.id) || '',
    kw: kw ? kw.value : null,
    selStart: kw ? kw.selectionStart : null,
    selEnd: kw ? kw.selectionEnd : null,
    scroll: sc ? sc.scrollTop : 0,
    details: Array.from(document.querySelectorAll('#mainBody details')).map(d => d.open),
  };
}
function restoreTxViewState(s) {
  if (!s) return;
  const kw = document.getElementById('txSearchKw');
  if (kw && s.kw !== null && kw.value !== s.kw) kw.value = s.kw;
  const sc = document.querySelector('.tx-detail-scroll');
  if (sc) sc.scrollTop = s.scroll || 0;
  const ds = document.querySelectorAll('#mainBody details');
  (s.details || []).forEach((open, i) => { if (ds[i]) ds[i].open = open; });
  if (!s.focusId) return;
  const el = document.getElementById(s.focusId);
  if (!el || !el.focus) return;
  el.focus();
  try { if (s.selStart !== null && s.selStart !== undefined && el.setSelectionRange) el.setSelectionRange(s.selStart, s.selEnd); } catch (e) { /* 类型不支持选区则忽略 */ }
}

// —— 各统计区块的独立统计期间 ——
// 经营总览 / 核心资产净额 / 收支渠道明细 / 收支 TOP 渠道 / 流水明细 各自可选期间，
// 默认「跟随顶部」；一旦为某区块选定期间，该区块按自己的区间单独取数，互不影响。
const TX_BLOCKS = [
  { key: 'ov', name: '经营总览', short: '经营总览' },
  { key: 'kpi', name: '核心资产净额', short: '资产净额' },
  { key: 'ch', name: '收支渠道明细', short: '渠道明细' },
  { key: 'top', name: '收支 TOP 渠道', short: 'TOP 渠道' },
  { key: 'detail', name: '流水明细', short: '流水明细' },
];
const TX_PERIOD_OPTS = [
  ['follow', '跟随顶部'], ['all', '全部'], ['today', '今日'], ['week', '本周'],
  ['month', '本月'], ['quarter', '本季度'], ['year', '本年'], ['custom', '自定义'],
];
let __txBlockPeriod = { ov: 'follow', kpi: 'follow', ch: 'follow', top: 'follow', detail: 'follow' };
let __txBlockData = {}; // key → { fin, rows, total, label }

// 某区块实际生效的区间（'follow' = 用顶部选中的区间）
function txRangeOfBlock(key) {
  const mode = __txBlockPeriod[key] || 'follow';
  if (mode === 'follow') return { from: __txRangeFrom, to: __txRangeTo, label: __txRangeLabel || '全部' };
  if (mode === 'custom') return { from: __txRangeFrom, to: __txRangeTo, label: (__txRangeFrom || '不限') + ' ～ ' + (__txRangeTo || '至今') };
  const r = txRangeOf(mode);
  return { from: r.from, to: r.to, label: r.label };
}
function txBlockFin(key) { const d = __txBlockData[key]; return (d && d.fin) || __txFin || clientTxFin(__txAllRows || []); }
function txBlockRows(key) { const d = __txBlockData[key]; return (d && d.rows) || __txAllRows || []; }
function txBlockLabel(key) { const d = __txBlockData[key]; return (d && d.label) || __txRangeLabel || '全部'; }
function txBlockTotal(key) { const d = __txBlockData[key]; return d ? d.total : (__txAllRows || []).length; }
// 模块期间控件（就地放在模块标题处，与顶部「各模块独立筛选」两处实时联动）
// 外观是按钮：模块名（可选）+ 当前模式 + 下拉箭头；一旦选了独立期间整体高亮
function txBlockPill(key, showName, small) {
  const block = TX_BLOCKS.find(b => b.key === key) || { name: '' };
  const cur = __txBlockPeriod[key] || 'follow';
  const on = cur === 'follow' ? '' : ' on';
  const nameHtml = showName ? `<span class="tx-pill-name">${escapeHtml(block.short || block.name)}</span>` : '';
  const title = `该模块的独立统计期间（默认跟随顶部）；当前生效：${txBlockLabel(key)}`;
  return `<span class="tx-blk-pill${on}${small ? ' sm' : ''}" title="${escapeAttr(title)}">${nameHtml}`
    + `<select class="tx-pill-sel" onchange="setTxBlockRange('${key}', this.value)">`
    + TX_PERIOD_OPTS.map(([v, t]) => `<option value="${v}"${cur === v ? ' selected' : ''}>${escapeHtml(t)}</option>`).join('')
    + `</select><span class="tx-pill-caret">&#9662;</span></span>`;
}
function setTxBlockRange(key, mode) {
  __txBlockPeriod[key] = mode || 'follow';
  loadTransactionsView();
}
function resetTxBlockRanges() {
  TX_BLOCKS.forEach(b => { __txBlockPeriod[b.key] = 'follow'; });
  loadTransactionsView();
}
// 是否有任意区块使用了独立期间（用于顶部提示）
function anyTxBlockIndependent() { return TX_BLOCKS.some(b => (__txBlockPeriod[b.key] || 'follow') !== 'follow'); }

// 取数序号：定时刷新与广播刷新可能并发，只允许最新一次结果落地，避免旧响应覆盖新数据
let __txLoadToken = 0;
// 上一次成功渲染的数据签名：内容完全相同就不再重建 DOM（页面不再「隔几秒整页闪一次」）
let __txSig = null;
function txRowsSignature(rows) {
  let h = 5381;
  for (const r of rows) {
    const s = `${r.ts}|${r.type}|${r.amount}|${r.ticketCount}|${r.points}|${r.account}|${r.memberNo}`;
    for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  }
  return h;
}
function txFinSignature(f) {
  const x = f || {};
  return [x.count || 0, x.balanceNet || 0, x.ticketNet || 0, x.monthlyNet || 0, x.championNet || 0,
    x.points || 0, x.recharge || 0, JSON.stringify(x.channels || [])].join(',');
}
// 全页签名：顶部区间 + 五个区块各自的期间与数据都算进去
function txDataSignature() {
  const parts = [__txOffline ? 1 : 0, __txRangeLabel || ''];
  for (const b of TX_BLOCKS) {
    const d = __txBlockData[b.key] || {};
    parts.push(`${b.key}:${__txBlockPeriod[b.key] || 'follow'}:${(d.rows || []).length}:${txRowsSignature(d.rows || [])}:${txFinSignature(d.fin)}`);
  }
  return parts.join('#');
}

// 取某一区间（from/to 为空串 = 全部）的流水明细 + 财务汇总；服务器不可达时用本机本地会员流水兜底
async function fetchTxRangeData(from, to) {
  const qs = new URLSearchParams();
  if (from) qs.set('from', from);
  if (to) qs.set('to', to);
  // 全局流水按页内门店筛选器过滤：超管可指定门店（留空=全部）；店长由服务端强制本店，此处不传
  if (__txStoreId) qs.set('storeId', __txStoreId);
  const qstr = qs.toString();
  const server = await adminApi('/api/admin/global-transactions' + (qstr ? '?' + qstr : ''));
  const rows = (server.rows || []).map(r => ({
    time: r.time || fmtDateTime(r.ts), ts: r.ts,
    account: r.account || r.nickname || '', phone: r.phone || '', memberNo: r.memberNo || 0,
    type: r.type, typeLabel: r.typeLabel || globalTxLabel(r.type),
    amount: r.amount || 0, ticketCount: r.ticketCount || 0, points: r.points || 0, desc: r.desc || '',
    source: r.source || 'server', operator: r.operator || '系统',
  }));
  return { rows, fin: server.fin || null, total: server.total || rows.length, offline: false };
}
function localTxRangeData(from, to) {
  const inRange = (ts) => {
    const t = new Date(ts).getTime(); if (isNaN(t)) return true;
    if (from) { const f = new Date(from + 'T00:00:00').getTime(); if (t < f) return false; }
    if (to) { const e = new Date(to + 'T23:59:59.999').getTime(); if (t > e) return false; }
    return true;
  };
  const localMembers = {}; (Store.getMembers() || []).forEach(m => { localMembers[m.id] = m; });
  const rows = (Store.getTransactions() || []).filter(tx => inRange(tx.createdAt)).map(tx => {
    const m = localMembers[tx.memberId];
    return {
      time: fmtDateTime(tx.createdAt), ts: tx.createdAt,
      account: (m && m.name) || tx.memberId || '',
      phone: (m && m.phone) || '',
      memberNo: 0, type: tx.type, typeLabel: globalTxLabel(tx.type),
      amount: tx.amount || 0, ticketCount: tx.ticketCount || 0, points: tx.points || 0, desc: tx.desc || '',
      source: 'local', operator: tx.operator || '系统',
      storeId: (m && (m.storeId || MAIN_STORE_ID)) || MAIN_STORE_ID,
    };
  });
  // 离线兜底同样按门店筛选（本地会员流水按会员归属门店）
  const filtered = __txStoreId ? rows.filter(r => r.storeId === __txStoreId) : rows;
  return { rows: filtered, fin: clientTxFin(filtered), total: filtered.length, offline: true };
}

async function loadTransactionsView(opts) {
  const o = opts || {};
  const mainBody = document.getElementById('mainBody');
  if (!mainBody || currentPage !== 'transactions') return;
  const tk = ++__txLoadToken;
  // 确保门店列表已加载（门店筛选下拉需要）；首次进入可能早于 init 拉取
  if (!__storeList.length) { try { await loadStoreList(); } catch (e) { /* 忽略 */ } }
  // 快捷区间（今日/本周/本月/本季度/本年）按「此刻」重算：页面长时间挂起跨天后仍取到正确区间
  if (__txRangeMode !== 'all' && __txRangeMode !== 'custom') {
    const r = txRangeOf(__txRangeMode);
    __txRangeFrom = r.from;
    __txRangeTo = r.to;
    __txRangeLabel = r.label;
  }
  // skipPush：由广播/自动刷新触发时不再回推，避免多端广播回环
  if (!o.skipPush) { try { await syncLocalFlowToServer(); } catch (e) { /* 离线时忽略 */ } }
  // 汇总本次需要的所有区间（顶部 + 各区块独立期间），同一区间只取一次
  const wanted = {};
  wanted[`${__txRangeFrom}|${__txRangeTo}`] = { from: __txRangeFrom, to: __txRangeTo };
  TX_BLOCKS.forEach(b => { const r = txRangeOfBlock(b.key); wanted[`${r.from}|${r.to}`] = { from: r.from, to: r.to }; });
  const dataOf = {};
  let offline = false;
  await Promise.all(Object.keys(wanted).map(async (k) => {
    const { from, to } = wanted[k];
    try {
      dataOf[k] = await fetchTxRangeData(from, to);
    } catch (e) {
      offline = true;
      dataOf[k] = localTxRangeData(from, to);
    }
  }));
  if (tk !== __txLoadToken) return; // 已有更新的取数在途，丢弃本次结果
  __txOffline = offline;
  const topData = dataOf[`${__txRangeFrom}|${__txRangeTo}`] || { rows: [], fin: null, total: 0 };
  __txAllRows = topData.rows;
  __txFin = topData.fin;
  __txTotal = topData.total;
  __txBlockData = {};
  TX_BLOCKS.forEach(b => {
    const r = txRangeOfBlock(b.key);
    const d = dataOf[`${r.from}|${r.to}`] || topData;
    __txBlockData[b.key] = { rows: d.rows, fin: d.fin, total: d.total, label: r.label };
  });
  // 自动/广播刷新时数据没变就什么都不做（不重建 DOM、不更新时间戳），页面完全看不出刷新；
  // 但经营总览的库存/会员数是时点值，仍单独刷新一次（其内部同样只在内容变化时才重绘）。
  const sig = txDataSignature();
  if (o.keepView && sig === __txSig && document.getElementById('txDetailBody')) {
    loadOverviewStats('finOverviewSlot');
    return;
  }
  __txSig = sig;
  const keep = o.keepView ? captureTxViewState() : null;
  renderTransactionsTable(mainBody);
  if (keep) restoreTxViewState(keep);
  markTxRefreshed();
}

/* —— 全局流水页：资产变动单元格（区分 门票/月票/冠军卡/积分/邀请函） —— */
function txAssetCell(r) {
  const t = String(r.type || '');
  const n = r.ticketCount || 0;
  const pts = r.points || 0;
  if (t.startsWith('monthly')) return n === 0 ? '<span class="num-mute">-</span>' : `<span class="tag-pill monthly">🗓 ${n > 0 ? '+' : ''}${n} 月票</span>`;
  if (t.startsWith('champion')) return n === 0 ? '<span class="num-mute">-</span>' : `<span class="tag-pill champion">🏆 ${n > 0 ? '+' : ''}${n} 冠军卡</span>`;
  if (t === 'points_award') return pts > 0 ? `<span class="tag-pill points">⭐ +${pts} 积分</span>` : '<span class="num-mute">-</span>';
  if (t.startsWith('invitation')) return '<span class="num-mute">-</span>';
  if (n > 0) return `<span class="tx-asset num-up">+${n} 张</span>`;
  if (n < 0) return `<span class="tx-asset num-down">${n} 张</span>`;
  return '<span class="num-mute">-</span>';
}
function txMoneyCell(am) {
  if (am > 0) return `<span class="tx-asset num-up">+¥${fmtMoney(am)}</span>`;
  if (am < 0) return `<span class="tx-asset num-down">-¥${fmtMoney(Math.abs(am))}</span>`;
  return '<span class="num-mute">-</span>';
}
// 组合「资产变动 + 金额变动」（单列展示时使用，两段都有则用分隔符并列）
function txChangeCell(tx) {
  const parts = [];
  const a = txAssetCell(tx);
  const m = txMoneyCell(tx.amount || 0);
  if (!/num-mute">-</.test(a)) parts.push(a);
  if (!/num-mute">-</.test(m)) parts.push(m);
  return parts.length ? parts.join('<span style="margin:0 4px;color:var(--color-border);">|</span>') : '<span class="num-mute">-</span>';
}
// —— 收支渠道明细（区分 充值/管理员发放/奖励/兑换/报名 等）——
const TX_CHANNEL_META = {
  money: { label: '余额', unit: '¥', dirIn: '收入', dirOut: '支出' },
  ticket: { label: '门票', unit: '张', dirIn: '流入', dirOut: '流出' },
  monthly: { label: '月票', unit: '张', dirIn: '流入', dirOut: '流出' },
  champion: { label: '冠军卡', unit: '张', dirIn: '流入', dirOut: '流出' },
  points: { label: '积分', unit: '分', dirIn: '获得', dirOut: '消耗' },
  invitation: { label: '邀请函', unit: '笔', dirIn: '—', dirOut: '—' },
};
// 各资产组的合计行文案（读 self 汇总字段，渠道行与其自洽）
function txChannelSummary(a, fin, chs) {
  const cnt = chs.reduce((s, e) => s + e.count, 0);
  switch (a) {
    case 'money': return `收入 <span class="num-up">+¥${fmtMoney(fin.balanceIn)}</span> · 支出 <span class="num-down">-¥${fmtMoney(fin.balanceOut)}</span> · 净 <b>¥${fmtMoney(fin.balanceNet)}</b>`;
    case 'ticket': return `流入 +${fin.ticketIn} · 流出 -${fin.ticketOut} · 净 <b>${fin.ticketNet >= 0 ? '+' : ''}${fin.ticketNet}</b>（张）`;
    case 'monthly': return `流入 +${fin.monthlyIn} · 流出 -${fin.monthlyOut} · 净 <b>${fin.monthlyNet >= 0 ? '+' : ''}${fin.monthlyNet}</b>（张）`;
    case 'champion': return `奖励/发放 ${fin.championIn} · 使用/扣减 ${fin.championOut} · 净 <b>${fin.championNet >= 0 ? '+' : ''}${fin.championNet}</b>（张）`;
    case 'points': return `合计 <b>${(fin.points || 0).toLocaleString('zh-CN')}</b> 分 · 奖励 ${cnt} 笔`;
    case 'invitation': return `发放 ${fin.invitationIssue} · 报名核销 ${fin.invitationUse} · 返还 ${fin.invitationRefund}（笔）`;
    default: return '';
  }
}
// 页面「收支渠道明细」表 HTML（资产 → 渠道 → 方向 → 笔数/数量/金额）
function txChannelHtml(fin) {
  if (!fin || !Array.isArray(fin.channels)) return '';
  const M = TX_CHANNEL_META;
  const order = ['money', 'ticket', 'monthly', 'champion', 'points', 'invitation'];
  const blocks = [];
  order.forEach(a => {
    const list = fin.channels.filter(e => e.asset === a);
    if (!list.length) return;
    const rows = list.map(e => {
      const dirCls = e.dir === 'in' ? 'dir-in' : 'dir-out';
      const dirTxt = a === 'invitation' ? '—' : (e.dir === 'in' ? M[a].dirIn : M[a].dirOut);
      const qtyTxt = e.asset === 'money' ? '-' : (e.qty !== 0 ? (e.qty > 0 ? '+' : '') + e.qty + ' ' + M[a].unit : '-');
      const amtTxt = e.asset === 'money' && e.amount !== 0 ? (e.amount > 0 ? '+' : '') + '¥' + fmtMoney(e.amount) : '-';
      return `<tr>
        <td>${M[a].label}</td>
        <td class="ch-label">${escapeHtml(e.label)}</td>
        <td class="${dirCls}">${dirTxt}</td>
        <td class="t-num">${e.count}</td>
        <td class="t-num">${qtyTxt}</td>
        <td class="t-num">${amtTxt}</td>
      </tr>`;
    }).join('');
    blocks.push(`<tr class="ch-head"><td colspan="6">${M[a].label}（${M[a].unit}）　<span class="net">${txChannelSummary(a, fin, list)}</span></td></tr>${rows}`);
  });
  if (!blocks.length) return '';
  return `<div class="table-scroll"><table class="data-table ch-table">
    <thead><tr><th>资产科目</th><th>渠道 / 来源</th><th>方向</th><th class="t-num">笔数</th><th class="t-num">变动数量</th><th class="t-num">金额(¥)</th></tr></thead>
    <tbody>${blocks.join('')}</tbody>
  </table></div>`;
}
// CSV 用渠道段（每行 ≤6 列：资产·渠道 / 方向 / 笔数 / 数量 / 金额）
function txChannelCsvRows(fin) {
  const M = TX_CHANNEL_META;
  const order = ['money', 'ticket', 'monthly', 'champion', 'points', 'invitation'];
  const out = [];
  if (!fin || !Array.isArray(fin.channels)) return out;
  order.forEach(a => {
    const list = fin.channels.filter(e => e.asset === a);
    if (!list.length) return;
    const summary = txChannelSummary(a, fin, list).replace(/<[^>]+>/g, '');
    out.push([M[a].label + '（' + M[a].unit + '）', summary]);
    list.forEach(e => {
      const dirTxt = a === 'invitation' ? '—' : (e.dir === 'in' ? M[a].dirIn : M[a].dirOut);
      const qtyTxt = e.asset === 'money' ? '' : (e.qty !== 0 ? ((e.qty > 0 ? '+' : '') + e.qty + ' ' + M[a].unit) : '');
      const amtTxt = e.asset === 'money' && e.amount !== 0 ? ((e.amount > 0 ? '+' : '') + e.amount) : '';
      out.push([M[a].label + ' · ' + e.label, dirTxt, '笔数 ' + e.count, qtyTxt, amtTxt]);
    });
  });
  return out;
}
// CSV 导出用的分科目数值（与页面 txAssetCell 同口径）
function txAssetSplit(r) {
  const t = String(r.type || '');
  const n = r.ticketCount || 0;
  const pts = r.points || 0;
  if (t.startsWith('monthly')) return [0, n, 0, 0];
  if (t.startsWith('champion')) return [0, 0, n, 0];
  if (t === 'points_award') return [0, 0, 0, pts];
  if (t.startsWith('invitation')) return [0, 0, 0, 0];
  return [n, 0, 0, 0];
}
// 关键字命中范围：账户名称 / 编号(#memberNo) / 手机号 / 类型 / 操作人 / 说明，全小写模糊匹配。
function txFilteredRows() {
  const kw = (__txFilter.kw || '').trim().toLowerCase();
  const type = __txFilter.type || '';
  const src = __txFilter.src || '';
  return txBlockRows('detail').filter(r => {
    const hay = [
      r.account || '', r.phone || '',
      r.memberNo ? '#' + String(r.memberNo).padStart(7, '0') : '',
      r.typeLabel || '', r.operator || '', r.desc || '',
    ].join(' ').toLowerCase();
    return (!kw || hay.includes(kw))
      && (!type || r.type === type || r.typeLabel === type)
      && (!src || r.source === src);
  });
}
function resetTxFilter() {
  __txFilter = { kw: '', type: '', src: '' };
  const kwEl = document.getElementById('txSearchKw'); if (kwEl) kwEl.value = '';
  const tyEl = document.getElementById('txTypeSel'); if (tyEl) tyEl.value = '';
  const srEl = document.getElementById('txSrcSel'); if (srEl) srEl.value = '';
  applyTxDetailFilter();
}
// 增量刷新明细相关区域（输入框所在 DOM 不动，避免输入焦点/中文输入法被打断）
function applyTxDetailFilter() {
  const rows = txFilteredRows();
  __txHasMore = false; // 明细全量渲染，不截断
  const tbody = document.getElementById('txDetailBody');
  if (tbody) tbody.innerHTML = txRowsHtml(rows);
  const meta = document.getElementById('txMetaCount');
  if (meta) meta.textContent = `共 ${txBlockTotal('detail').toLocaleString('zh-CN')} 条 · 当前筛出 ${rows.length} 条`;
  // 列小计（仅明细行层面：门票非月票/冠军卡/邀请函/积分）
  let subTicket = 0, subMoney = 0;
  rows.forEach(r => {
    const t = String(r.type || '');
    if ((r.ticketCount || 0) !== 0 && !t.startsWith('monthly') && !t.startsWith('champion') && !t.startsWith('invitation') && t !== 'points_award') subTicket += r.ticketCount || 0;
    subMoney += r.amount || 0;
  });
  const sub = document.getElementById('txSubtotalText');
  if (sub) {
    const sgn = v => (v > 0 ? '+' : '') + v;
    const fmt = v => fmtMoney(Math.abs(v));
    const netCls = v => v > 0 ? 'num-up' : (v < 0 ? 'num-down' : 'num-mute');
    sub.innerHTML = `列小计（随明细筛选）：门票净 <b class="${netCls(subTicket)}">${sgn(subTicket)} 张</b> · 金额净 <b class="${netCls(subMoney)}">${subMoney !== 0 ? (subMoney > 0 ? '+' + fmt(subMoney) : '-' + fmt(subMoney)) : '¥0'}</b>`;
  }
  const hint = document.getElementById('txDetailHint');
  if (hint) hint.textContent = '时间倒序 · 全部 ' + rows.length.toLocaleString('zh-CN') + ' 条（无截断）';
}
// 变动后余额单元格：展示该笔流水发生后的账户余额快照（历史老数据未记录时显示 —）
function txBalanceAfterCell(r) {
  const v = r.balanceAfter;
  if (v === null || v === undefined) return '<span class="num-mute" title="该记录早于余额快照功能上线，无历史快照">—</span>';
  const parts = [`<span style="color:var(--color-gold);">¥${fmtMoney(Number(v) || 0)}</span>`];
  const a = r.assetsAfter;
  if (a) {
    const bits = [];
    if (Number(a.tickets)) bits.push(`🎫${a.tickets}`);
    if (Number(a.monthlyTickets)) bits.push(`🗓${a.monthlyTickets}`);
    if (Number(a.championCards)) bits.push(`🏆${a.championCards}`);
    if (bits.length) parts.push(`<span class="tx-after-extra" title="该笔之后的门票/月票/冠军卡余额">${bits.join(' · ')}</span>`);
  }
  return parts.join('<br>');
}
// 明细行 HTML（全量渲染，不做条数截断；空态给整行占位提示）
function txRowsHtml(rows) {
  const head = rows.map(r => `
    <tr>
      <td>
        <div class="t-acc-name">${escapeHtml(r.account || '-')}</div>
        ${(r.memberNo || r.phone) ? `<div class="t-acc-sub">${r.memberNo ? '#' + String(r.memberNo).padStart(7, '0') : ''}${r.memberNo && r.phone ? ' · ' : ''}${escapeHtml(r.phone || '')}</div>` : ''}
      </td>
      <td class="t-time">${escapeHtml(r.time)}</td>
      <td>${r.source === 'local' ? '<span class="src-badge local" title="本地会员流水（本机浏览器）"><i></i>本地</span>' : '<span class="src-badge online" title="线上注册用户流水（服务器）"><i></i>线上</span>'}</td>
      <td><span class="badge badge-pending">${escapeHtml(r.typeLabel)}</span></td>
      <td class="t-num">${txAssetCell(r)}</td>
      <td class="t-num">${txMoneyCell(r.amount || 0)}</td>
      <td class="t-num">${txBalanceAfterCell(r)}</td>
      <td><div class="tx-desc" title="${escapeAttr(r.desc || '')}">${escapeHtml(r.desc || '-')}</div></td>
    </tr>`).join('');
  return head || '<tr><td colspan="8"><div class="tx-empty"><div class="icon">🔍</div>暂无匹配流水，试试调整搜索 / 类型 / 来源 / 统计期间</div></td></tr>';
}
// 全量渲染后给筛选控件绑定事件（输入防抖 220ms；中文输入法组合期间不刷新）
function bindTxDetailControls() {
  const kwEl = document.getElementById('txSearchKw');
  const tyEl = document.getElementById('txTypeSel');
  const srEl = document.getElementById('txSrcSel');
  let timer = null;
  const later = (ms) => { clearTimeout(timer); timer = setTimeout(() => { timer = null; applyTxDetailFilter(); }, ms); };
  if (kwEl) {
    kwEl.addEventListener('input', (e) => { if (e.isComposing) return; __txFilter.kw = kwEl.value; later(220); });
    kwEl.addEventListener('compositionend', () => { __txFilter.kw = kwEl.value; later(120); });
  }
  if (tyEl) tyEl.addEventListener('change', () => { __txFilter.type = tyEl.value; applyTxDetailFilter(); });
  if (srEl) srEl.addEventListener('change', () => { __txFilter.src = srEl.value; applyTxDetailFilter(); });
}

function renderTransactionsTable(mainBody) {
  // 每个统计区块用自己区间的汇总（默认跟随顶部，可按区块单独筛选）
  const finKpi = txBlockFin('kpi');
  const finCh = txBlockFin('ch');
  const finTop = txBlockFin('top');
  // 模块主标题：就地可改的期间控件 + 当前实际生效的期间徽标（与顶部筛选栏两处联动）
  const blkCtl = (key) => `<span class="tx-blk-ctl">${txBlockPill(key, false, true)}<span class="badge badge-registered tx-range-badge">${escapeHtml(txBlockLabel(key))}</span></span>`;
  // 次级位置（详细卡头 / 科目汇总）：只显示生效期间徽标，避免同一模块出现多个控件
  const blkBadge = (key) => `<span class="badge badge-registered tx-range-badge">${escapeHtml(txBlockLabel(key))}</span>`;
  const typeOptions = Object.keys(GLOBAL_TX_LABELS).map(k =>
    `<option value="${k}"${__txFilter.type === k ? ' selected' : ''}>${GLOBAL_TX_LABELS[k]}</option>`).join('');
  const chip = (mode, label) => `<button class="seg-btn${__txRangeMode === mode ? ' active' : ''}" data-mode="${mode}" onclick="setTxRange('${mode}')">${label}</button>`;
  const netCls = v => v > 0 ? 'num-up' : (v < 0 ? 'num-down' : 'num-mute');
  const sgn = v => (v > 0 ? '+' : '') + v;
  const kpi = (label, value, cls, sub, extraCls) => `
    <div class="tx-kpi${extraCls ? ' ' + extraCls : ''}">
      <div class="k-label">${label}</div>
      <div class="k-value ${cls || ''}">${value}</div>
      ${sub ? `<div class="k-sub">${sub}</div>` : ''}
    </div>`;
  const kpiRows = txBlockRows('kpi');
  const kpis = [
    kpi('余额净额（收入 − 支出）', (finKpi.balanceNet > 0 ? '+' : '') + '¥' + fmtMoney(finKpi.balanceNet), netCls(finKpi.balanceNet),
      `收入 ¥${fmtMoney(finKpi.balanceIn)} · 支出 ¥${fmtMoney(finKpi.balanceOut)}${finKpi.recharge > 0 ? '（其中充值 ¥' + fmtMoney(finKpi.recharge) + '）' : ''}`, 'k-main'),
    kpi('门票净变动（张）', sgn(finKpi.ticketNet), netCls(finKpi.ticketNet),
      `流入 +${finKpi.ticketIn} · 流出 -${finKpi.ticketOut}`, ''),
    kpi('月票净变动（张）', sgn(finKpi.monthlyNet), netCls(finKpi.monthlyNet),
      `流入 +${finKpi.monthlyIn} · 流出 -${finKpi.monthlyOut}`, ''),
    kpi('冠军卡净变动（张）', sgn(finKpi.championNet), netCls(finKpi.championNet),
      `奖励/发放 ${finKpi.championIn} · 使用/扣减 ${finKpi.championOut}`, 'k-gold'),
    kpi('奖励积分合计', (finKpi.points || 0).toLocaleString('zh-CN'), 'num-up',
      '名次奖励积分（按流水 points 字段精确汇总）', 'k-gold'),
    kpi('流水总笔数（线上 + 本地）', (finKpi.count || 0).toLocaleString('zh-CN'), '',
      (() => {
        const on = kpiRows.filter(r => r.source !== 'local').length;
        const lo = kpiRows.length - on;
        return `线上 ${on} 笔 · 本地 ${lo} 笔 · 邀请函 发放 ${finKpi.invitationIssue || 0} / 使用 ${finKpi.invitationUse || 0} / 返还 ${finKpi.invitationRefund || 0}`;
      })(), ''),
  ].join('');

  // —— 细致拆解：从收支渠道（fin.channels，与服务端 financialSummary 同口径）提取各业务维度 ——
  const chQty = (asset, dir, label) => {
    const e = (finCh.channels || []).find(x => x.asset === asset && x.dir === dir && x.label === label);
    return e ? Math.abs(e.qty || 0) : 0;
  };
  const chInfo = (asset, dir, label) =>
    (finCh.channels || []).find(x => x.asset === asset && x.dir === dir && x.label === label) || null;
  const purse = (unit, val, cls, sub) => kpi(`${unit}`, val, cls, sub);

  const rechargeInfo = chInfo('money', 'in', '充值');
  const detailKpis = [
    kpi('充值金额', '¥' + fmtMoney(finCh.recharge), 'num-up',
      `${rechargeInfo ? rechargeInfo.count : 0} 笔${finCh.balanceIn > finCh.recharge ? ' · 其他收入 ¥' + fmtMoney(finCh.balanceIn - finCh.recharge) : ''}`, 'k-main'),
    kpi('余额支出合计', '¥' + fmtMoney(finCh.balanceOut), 'num-down',
      `含兑换门票 / 管理员扣除等`, ''),
    purse('报名消耗门票', chQty('ticket', 'out', '报名') + ' 张', 'num-down', `共 ${(chInfo('ticket','out','报名')||{}).count || 0} 笔`),
    purse('Rebuy 消耗门票', chQty('ticket', 'out', 'Rebuy') + ' 张', 'num-down', `共 ${(chInfo('ticket','out','Rebuy')||{}).count || 0} 笔`),
    purse('Addon 消耗门票', chQty('ticket', 'out', 'Addon') + ' 张', 'num-down', `共 ${(chInfo('ticket','out','Addon')||{}).count || 0} 笔`),
    purse('奖励门票发出', chQty('ticket', 'in', '奖励门票') + ' 张', 'num-up', '名次奖励（进圈）'),
    purse('管理员发放门票', chQty('ticket', 'in', '管理员发放') + ' 张', 'num-up', '人工发放 / 赠送'),
    purse('管理员扣减门票', chQty('ticket', 'out', '扣门票') + ' 张', 'num-down', '违规 / 调整扣除'),
    purse('余额兑换门票', chQty('ticket', 'in', '余额兑换门票') + ' 张', 'num-up', `消耗余额 ¥${fmtMoney(Math.abs(chInfo('money','out','余额兑换门票') ? chInfo('money','out','余额兑换门票').amount : 0))}`),
    purse('冠军卡奖励', chQty('champion', 'in', '日常赛冠军奖励') + ' 张', 'num-up', '日常赛冠军 +1', 'k-gold'),
    purse('冠军赛消耗卡', chQty('champion', 'out', '冠军赛报名消耗') + ' 张', 'num-down', '冠军赛报名核销', 'k-gold'),
    purse('管理员扣减冠军卡', chQty('champion', 'out', '管理员扣减') + ' 张', 'num-down', '', 'k-gold'),
    purse('月票奖励发出', chQty('monthly', 'in', '奖励月票') + ' 张', 'num-up', '名次奖励'),
    purse('管理员发放月票', chQty('monthly', 'in', '管理员发放') + ' 张', 'num-up', ''),
    purse('月票使用', chQty('monthly', 'out', '使用月票') + ' 张', 'num-down', '报名消耗月票'),
    purse('管理员扣减月票', chQty('monthly', 'out', '扣月票') + ' 张', 'num-down', ''),
    kpi('邀请函流转', `${finCh.invitationIssue} / ${finCh.invitationUse}`, '', `发放 / 报名核销${finCh.invitationRefund ? ' · 返还 ' + finCh.invitationRefund : ''}`, ''),
    kpi('退赛退款笔数', (chInfo('money', 'in', '退赛退款') || {}).count || 0, 'num-up',
      `金额 ¥${fmtMoney(Math.abs((chInfo('money','in','退赛退款') || {}).amount || 0))}`, ''),
  ].join('');
  // —— 收支 TOP 渠道速览（取 channels 金额/数量最大的各 4 项，直观了解钱从哪来、流向哪） ——
  const chs = finTop.channels || [];
  const absA = x => Math.abs(x.amount || 0), absQ = x => Math.abs(x.qty || 0);
  const moneyInTop = chs.filter(x => x.asset === 'money' && x.dir === 'in').sort((a, b) => absA(b) - absA(a)).slice(0, 4);
  const moneyOutTop = chs.filter(x => x.asset === 'money' && x.dir === 'out').sort((a, b) => absA(b) - absA(a)).slice(0, 4);
  const assetTop = chs.filter(x => x.asset !== 'money').sort((a, b) => (absQ(b) * (b.asset === 'points' ? 100 : 1)) - (absQ(a) * (a.asset === 'points' ? 100 : 1))).slice(0, 4);
  const chTopBlock = (title, list, money) => `
    <div class="tx-ch-top">
      <div class="tx-ch-top-title">${title}</div>
      ${list.length === 0 ? '<div class="tx-ch-top-row" style="color:var(--color-text-dim);">无记录</div>' : ''}
      ${list.map(e => `
        <div class="tx-ch-top-row">
          <span class="tx-ch-top-label">${escapeHtml(e.label)}</span>
          <span class="${e.dir === 'in' ? 'num-up' : 'num-down'}">${money
            ? ((e.amount || 0) > 0 ? '+' : '') + '¥' + fmtMoney(e.amount || 0)
            : (((e.qty || 0) > 0 ? '+' : '') + (e.qty || 0) + ' ' + ((TX_CHANNEL_META[e.asset] || {}).unit || '张'))}
            <span class="tx-ch-top-count">· ${e.count} 笔</span></span>
        </div>`).join('')}
    </div>`;
  const topChannelsHtml = `
    <div class="tx-ch-top-grid">
      ${chTopBlock('余额 · 收入 TOP', moneyInTop, true)}
      ${chTopBlock('余额 · 支出 TOP', moneyOutTop, true)}
      ${chTopBlock('门票 / 月票 / 冠军卡 / 积分 TOP', assetTop, false)}
    </div>`;

  const groupRows = (finCh.groups || []).slice(0, 80).map(g => `
    <tr>
      <td><span class="badge badge-pending">${escapeHtml(g.label)}</span></td>
      <td class="t-num">${g.count}</td>
      <td class="t-num">${g.tickets !== 0 ? sgn(g.tickets) : '-'}</td>
      <td class="t-num">${g.monthly !== 0 ? sgn(g.monthly) : '-'}</td>
      <td class="t-num">${g.champion !== 0 ? sgn(g.champion) : '-'}</td>
      <td class="t-num">${g.points !== 0 ? g.points : '-'}</td>
      <td class="t-num">${g.amount !== 0 ? (g.amount > 0 ? '+' : '') + '¥' + fmtMoney(g.amount) : '-'}</td>
    </tr>`).join('') || '<tr><td colspan="7"><div class="tx-empty"><div class="icon">🗂️</div>当前区间无流水，可切换统计期间查看</div></td></tr>';
  const periodDesc = __txRangeMode === 'all' ? '统计期间：全部流水（本地 + 线上）' : `统计期间：${__txRangeLabel}`;
  const toolTitle = `<div class="tx-title">&#128176; 全局流水 · 财务报表
      <span class="tx-sub">${__txOffline ? '离线模式：服务器暂不可达，仅显示本机浏览器本地会员流水' : '线上注册用户 + 本地会员，统一口径'}</span></div>`;
  const segButtons = `${chip('all', '全部')}${chip('today', '今日')}${chip('week', '本周')}${chip('month', '本月')}${chip('quarter', '本季度')}${chip('year', '本年')}${chip('custom', '自定义')}`;
  // 门店筛选：超管可指定门店或看全部；店长由服务端强制本店，仅展示本店只读标签
  const myStoreName = (() => {
    for (const s of (__storeList || [])) if (myStoreIds.indexOf(s.id) >= 0) return storeDisplayName(s.name || '');
    return '';
  })();
  const storeFilterHtml = isSuperAdminMe()
    ? `<span class="tx-ft-store">
         <span class="tx-ft-label">门店</span>
         <select class="input tx-store-sel" id="txStoreFilter" onchange="setTxStoreFilter(this.value)">
           <option value="">全部门店</option>
           ${(__storeList || []).map(s => `<option value="${escapeHtml(s.id)}"${__txStoreId === s.id ? ' selected' : ''}>${escapeHtml(storeDisplayName(s.name || ''))}${s.status === 'disabled' ? '（已停用）' : ''}</option>`).join('')}
         </select>
       </span>`
    : (myStoreName ? `<span class="tx-ft-store"><span class="tx-ft-label">门店</span><span class="badge badge-registered">本店：${escapeHtml(myStoreName)}</span></span>` : '');
  // 置顶筛选栏里的「各模块独立期间」选择器（每模块一个，默认跟随顶部）
  // 顶部「各模块独立筛选」：与模块标题处同款控件（带模块名），两处联动
  const blockSelectors = TX_BLOCKS.map(b => txBlockPill(b.key, true, true)).join('');

  mainBody.innerHTML = `
    <div class="tx-filter-top" id="txFilterTop">
      <div class="tx-ft-row">
        <span class="tx-ft-label">整页统计期间</span>
        <div class="tx-seg">${segButtons}</div>
        <div class="tx-dates">
          <input class="input" type="date" id="tx_from" value="${escapeAttr(__txRangeFrom)}" onchange="setTxRangeCustom()">
          <span class="tx-sub">至</span>
          <input class="input" type="date" id="tx_to" value="${escapeAttr(__txRangeTo)}" onchange="setTxRangeCustom()">
        </div>
        <span class="badge badge-registered tx-range-badge">${escapeHtml(__txRangeLabel || '全部')}</span>
        ${storeFilterHtml}
        <span class="tx-count" id="txMetaCount"></span>
      </div>
      <div class="tx-ft-row tx-ft-mods">
        <span class="tx-ft-label">各模块独立筛选</span>
        ${blockSelectors}
        <button class="btn btn-sm" id="txResetBlocks" style="display:none;" onclick="resetTxBlockRanges()" title="把所有模块恢复为跟随顶部期间">&#8635; 全部跟随顶部</button>
        <span class="tx-sub" id="txBlocksHint"></span>
      </div>
    </div>

    <div id="finOverviewSlot"></div>

    <div class="control-panel">
      <div class="tx-head">
        ${toolTitle}
        <div class="tx-head-ctl" id="txHeadCtl"><button class="btn btn-sm" onclick="resetTxBlockRanges()" title="把所有模块恢复为跟随顶部期间">&#8635; 全部跟随顶部</button></div>
      </div>
      <div class="tx-kpi-group-title">&#128200; 核心资产净额 ${blkCtl('kpi')}</div>
      <div class="tx-kpis">${kpis}</div>
      <div class="tx-kpi-group-title">&#128269; 收支渠道明细（各业务维度拆解） ${blkCtl('ch')}</div>
      <div class="tx-kpis tx-kpis-detail">${detailKpis}</div>
      <div class="tx-kpi-group-title">&#127942; 收支 TOP 渠道（金额 / 数量最大的来源与去向） ${blkCtl('top')}</div>
      ${topChannelsHtml}
      <div class="tx-hint">
        ${__txOffline ? '<span class="hl">⚠ 服务器暂不可达</span>，仅能展示本机浏览器内的本地会员流水，线上数据未加载。' : ''}
        <span style="color:var(--color-text-dim);">${periodDesc} · 本地 = 本机浏览器会员流水（已镜像至服务器）；线上 = 服务器注册用户流水。</span>
        <span id="txSubtotalText"></span>
      </div>
      <details class="tx-footnote">
        <summary>&#128202; 财务口径与计算公式（点开查看）</summary>
        <div style="margin-top:6px;line-height:1.9;">${TX_FINANCE_NOTES.map(x => escapeHtml(x)).join('<br>')}</div>
      </details>
    </div>

    <div class="control-panel" style="padding-top:14px;">
      <div class="cp-header">
        <div style="display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;"><span style="font-size:14px;font-weight:600;">&#128200; 收支渠道明细（详细）</span><span class="tx-sub">逐项区分 充值 / 管理员发放 / 奖励 / 兑换 / 报名 / Rebuy 等来源与去向</span>${blkBadge('ch')}</div>
      </div>
      ${txChannelHtml(finCh) || '<div class="tx-empty"><div class="icon">🗂️</div>当前区间无流水</div>'}
      <details class="tx-fold">
        <summary>按类型（科目）汇总（点开查看） ${blkBadge('ch')}</summary>
        <div class="fold-body"><table class="data-table tx-group-table">
          <thead><tr><th>类型 / 科目</th><th class="t-num">笔数</th><th class="t-num">门票（张）</th><th class="t-num">月票</th><th class="t-num">冠军卡</th><th class="t-num">积分</th><th class="t-num">金额变动（¥）</th></tr></thead>
          <tbody>${groupRows}</tbody>
        </table></div>
      </details>
    </div>

    <div class="control-panel" style="padding-top:14px;">
      <div class="cp-header">
        <div style="display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;"><span style="font-size:14px;font-weight:600;">流水明细</span><span class="tx-sub" id="txDetailHint">时间倒序</span>${blkCtl('detail')}</div>
        <button class="btn btn-sm btn-primary" onclick="exportTransactionsCsv()">&#11015; 导出报表 CSV</button>
      </div>
      <div class="tx-filterbar" style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:10px 0 10px;">
        <input class="input" id="txSearchKw" style="flex:1;min-width:230px;max-width:400px;" placeholder="&#128269; 搜索：账户 / 手机号 / 编号 / 类型 / 操作人 / 说明" value="${escapeAttr(__txFilter.kw)}" autocomplete="off">
        <select class="input" id="txTypeSel" style="width:128px;"><option value="">全部类型</option>${typeOptions}</select>
        <select class="input" id="txSrcSel" style="width:100px;"><option value="">全部来源</option><option value="server"${__txFilter.src === 'server' ? ' selected' : ''}>线上</option><option value="local"${__txFilter.src === 'local' ? ' selected' : ''}>本地</option></select>
        <button class="btn btn-sm" onclick="resetTxFilter()" title="清空搜索 / 类型 / 来源筛选">&#8635; 重置筛选</button>
      </div>
      <div class="tx-detail-scroll">
        <table class="data-table sticky-first tx-table">
          <thead><tr><th>账户 / 手机号</th><th>时间</th><th>来源</th><th>类型</th><th class="t-num">资产变动</th><th class="t-num">余额变动</th><th class="t-num">变动后余额</th><th>说明</th></tr></thead>
          <tbody id="txDetailBody"></tbody>
        </table>
      </div>
    </div>`;
  // 顶部财务快照：从「赛事总览」移入全局流水，全部期间累计，已缓存避免筛选时重拉
  const rb = document.getElementById('txResetBlocks');
  if (rb) rb.style.display = anyTxBlockIndependent() ? '' : 'none';
  const bh = document.getElementById('txBlocksHint');
  if (bh) {
    const indep = TX_BLOCKS.filter(b => (__txBlockPeriod[b.key] || 'follow') !== 'follow');
    bh.textContent = indep.length ? `已独立：${indep.map(b => b.name).join('、')}` : '';
    bh.style.display = indep.length ? '' : 'none';
  }
  const hc = document.getElementById('txHeadCtl');
  if (hc) hc.style.display = anyTxBlockIndependent() ? '' : 'none';
  loadOverviewStats('finOverviewSlot');
  bindTxDetailControls();
  applyTxDetailFilter();
}

function exportTransactionsCsv() {
  if (!isSuperAdminMe()) { showToast('仅超级管理员可导出', 'warning'); return; }
  const rows = txFilteredRows();
  const esc = (v) => { const s = String(v === undefined || v === null ? '' : v); return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  const fin = txBlockFin('detail'); // CSV 报表口径 = 流水明细模块当前期间
  const period = __txRangeMode === 'all' ? '全部' : (__txRangeLabel === '自定义' ? ((__txRangeFrom || '不限') + ' ～ ' + (__txRangeTo || '至今')) : (__txRangeLabel || '全部'));
  const head = ['时间', '来源', '账户', '手机号', '编号', '类型', '操作人', '门票变动(张)', '月票变动', '冠军卡变动', '积分', '余额变动(¥)', '变动后余额(¥)', '说明'];
  const lines = rows.map(r => {
    const sp = txAssetSplit(r);
    const sd = v => (v > 0 ? '+' : '') + v;
    return [r.time, r.source === 'local' ? '本地' : '线上', r.account, r.phone || '',
      r.memberNo ? '#' + String(r.memberNo).padStart(7, '0') : '', r.typeLabel, r.operator || '系统',
      sp[0] !== 0 ? sd(sp[0]) : '', sp[1] !== 0 ? sd(sp[1]) : '', sp[2] !== 0 ? sd(sp[2]) : '',
      sp[3] !== 0 ? sp[3] : '', (r.amount || 0) !== 0 ? sd(r.amount) : '',
      (r.balanceAfter === null || r.balanceAfter === undefined) ? '' : r.balanceAfter, r.desc || ''].map(esc).join(',');
  });
  const R = (label, val, note) => {
    const a = new Array(14).fill('');
    a[0] = label; a[1] = String(val); if (note) a[13] = note;
    return a.map(esc).join(',');
  };
  const totals = [
    R('余额收入(¥)', fmtMoney(fin.balanceIn), fin.recharge > 0 ? '其中充值 ' + fmtMoney(fin.recharge) : '金额为正之和'),
    R('余额支出(¥)', fmtMoney(fin.balanceOut), '金额为负之和的绝对值'),
    R('余额净额(¥)', fmtMoney(fin.balanceNet), '收入 − 支出'),
    R('门票 流入/流出/净(张)', `+${fin.ticketIn} / -${fin.ticketOut} / ${fin.ticketNet >= 0 ? '+' : ''}${fin.ticketNet}`, '奖励+发放+返还+兑换 − 报名−Rebuy−Addon−扣票'),
    R('月票净变动(张)', (fin.monthlyNet >= 0 ? '+' : '') + fin.monthlyNet, '流入 ' + fin.monthlyIn + ' / 流出 ' + fin.monthlyOut),
    R('冠军卡净变动(张)', (fin.championNet >= 0 ? '+' : '') + fin.championNet, '奖励/发放 ' + fin.championIn + ' − 使用/扣减 ' + fin.championOut),
    R('奖励积分合计', String(fin.points), '名次奖励积分'),
    R('邀请函 发放/使用/返还', `${fin.invitationIssue} / ${fin.invitationUse} / ${fin.invitationRefund}`, '笔数'),
  ];
  const channelPad = (arr) => {
    const a = new Array(14).fill('');
    arr.forEach((v, i) => { a[i] = String(v === undefined || v === null ? '' : v); });
    return a.map(esc).join(',');
  };
  const channelSection = txChannelCsvRows(fin);
  const sumLines = [
    ...totals,
    '',
    '收支渠道明细（充值/管理员发放/奖励/兑换/报名/Rebuy 等，每行一个渠道）',
    ...channelSection.map(r => channelPad(r)),
    '',
    '财务口径说明',
  ].concat(TX_FINANCE_NOTES.map(n => R('', '', n)));
  const all = [
    ['全局流水（财务报表）'].join(','),
    R('生成时间', new Date().toLocaleString('zh-CN')),
    R('统计期间', period, '线上注册用户 + 本地会员流水'),
    R('总笔数（当前筛选）', String(rows.length)),
    '',
    ...sumLines,
    '',
    head.join(','),
    ...lines,
  ];
  const blob = new Blob(['\ufeff' + all.join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `全局流水报表_${period.replace(/[～~：: /]/g, '_')}_${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
  showToast(`已导出 ${rows.length} 条流水（${period}）`, 'success');
}

async function renderOperationLogs(headerActions, mainBody) {
  headerActions.innerHTML = `<button class="btn btn-sm" onclick="refreshOpLogs()">&#8635; 刷新</button>`;
  mainBody.innerHTML = `<div class="empty-state"><div class="icon">&#128221;</div><div>加载中...</div></div>`;
  await loadOpLogs(mainBody);
}

// 操作日志详情弹窗：最近一次合并列表缓存（按索引定位）+ 赛事类型 code 转中文（与列表展示共用）
let lastMergedLogs = [];
// 操作类型中文映射（列表展示与详情弹窗共用，避免重复定义导致作用域不可见）
const OPLOG_ACTION_LABELS = {
  login: '登录', logout: '退出', recharge: '充值', reset_user_password: '重置用户密码',
  issue_ticket: '送门票', deduct_ticket: '扣门票',
  issue_monthly_ticket: '送月票', deduct_monthly_ticket: '扣月票',
  issue_champion_card: '送冠军卡', deduct_champion_card: '扣冠军卡',
  invitation_issue: '发邀请函', invitation_revoke: '撤回邀请函',
  disable_user: '禁用用户', enable_user: '启用用户', disable_admin: '禁用管理员', enable_admin: '启用管理员',
  delete_user: '删除用户',
  add_member: '添加会员', delete_member: '删除会员',
  admin_signup: '代报名', admin_rebuy: '代Rebuy', admin_addon: '代Addon', admin_withdraw: '代退赛',
  update_config: '修改配置', add_admin: '新增管理员', remove_admin: '删除管理员', change_password: '修改密码',
  whitelist_add: '新增白名单', whitelist_edit: '编辑白名单', whitelist_delete: '移除白名单',
  disable_member: '禁用会员', enable_member: '启用会员',
  report_config: '报表任务配置', report_export: '导出报表', backup_config: '自动备份配置',
  backup_export: '完整备份', restore_data: '恢复备份', mark_kill: '标记击杀', undo_kill: '撤销击杀',
  finish_tournament: '结束比赛(结算)', local_flow_sync: '本地流水同步',
  login_failed: '登录失败', edit_user: '编辑用户',
  create_tournament: '创建比赛', edit_tournament: '编辑比赛', delete_tournament: '删除比赛',
  duplicate_tournament: '复制比赛', start_tournament: '开赛',
  update_api_key: '更新密钥', update_seasons: '赛季配置', update_notice: '更新通知',
  email_test: '邮件测试', admin_setup: '初始化管理员', reset_data: '重置数据',
  bulk_email: '批量邮件', pause_tournament: '暂停比赛', resume_tournament: '继续比赛',
  edit_member: '编辑会员', bulk_add_players: '批量导入选手',
  eliminate_player: '淘汰选手', revive_player: '复活选手',
  sms_config: '短信配置', sms_test: '短信测试', rename_username: '修改账号名',
  register: '注册账号',
  recharge_create: '发起充值', recharge_paid: '充值到账', recharge_config: '充值配置', recharge_cancel: '取消充值',
  register_by_phone: '手机验证码注册', exchange_ticket: '兑换门票',
  export_local_data: '导出本机数据', import_local_data: '导入本机数据', clear_local_data: '清空本机数据',
  large_op_alert_config: '大额告警配置',
  bind_phone: '绑定/更换手机号', unbind_phone: '解绑手机号',
  bind_email: '绑定/更换邮箱', unbind_email: '解绑邮箱',
  update_score_types: '自定义积分类型',
};
function logEntTxt(s) {
  const t = String(s == null ? '' : s);
  let out = t;
  const keys = Object.keys(ADMIN_TOURNAMENT_TYPE_LABELS).sort((a, b) => b.length - a.length);
  for (const k of keys) {
    const esc = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp('(^|[^A-Za-z0-9_])' + esc + '(?![A-Za-z0-9_])', 'g');
    out = out.replace(re, (m, lead) => lead + ADMIN_TOURNAMENT_TYPE_LABELS[k]);
  }
  return out;
}

async function loadOpLogs(mainBody) {
  if (!mainBody) mainBody = document.getElementById('mainBody');
  // 权限隔离依赖当前管理员身份：先确保身份已解析，否则本机日志按空操作人过滤会漏掉「充值/发门票」等本机记录
  if (!currentAdminUsername) {
    try { await refreshMyAdminIdentity(); } catch (e) {}
  }
  const q = new URLSearchParams({ page: oplogFilter.page || 1, pageSize: 50 });
  if (oplogFilter.action) q.set('action', oplogFilter.action);
  if (oplogFilter.admin) q.set('admin', oplogFilter.admin);
  if (getCurrentStoreId()) q.set('storeId', getCurrentStoreId()); // 多门店：按当前门店筛选操作日志
  try {
    const data = await adminApi('/api/admin/operation-logs?' + q.toString());
    const logs = data.logs || [];
    // 本机操作日志（本地会员充值/发票/扣票/增删会员等）与服务器日志合并展示
    const localLogs = (() => {
      try { return JSON.parse(localStorage.getItem(LOCAL_OPLOG_KEY) || '[]'); } catch (e) { return []; }
    })();
    // 本机日志的操作人就是本机登录的管理员：按当前登录名回填缺失或「未登录」的条目。
    const identityNow = currentAdminUsername || getCachedAdminUsername();
    if (identityNow && Array.isArray(localLogs)) {
      let fixed = 0;
      for (const lg of localLogs) {
        if (!lg.adminUsername || lg.adminUsername === '未登录') { lg.adminUsername = identityNow; fixed++; }
      }
      if (fixed) { try { localStorage.setItem(LOCAL_OPLOG_KEY, JSON.stringify(localLogs)); } catch (e) { /* ignore */ } }
    }
    const visibleLocalLogs = isSuperAdminMe()
      ? localLogs
      : (Array.isArray(localLogs) ? localLogs.filter(l => (l.adminUsername || '') === currentAdminUsername) : []);
    const localCount = visibleLocalLogs.length;
    // 本机日志在服务器分页之前合并：第 1 页插入；并调整总数显示
    const toTs = (v) => { const t = new Date(v).getTime(); return isNaN(t) ? 0 : t; };
    const mergedLogs = (oplogFilter.page <= 1 ? visibleLocalLogs : []).concat(logs)
      .sort((a, b) => toTs(b.ts) - toTs(a.ts));
    const mergedTotal = localCount + (data.total || 0);
    lastMergedLogs = mergedLogs;
    const actionOptions = Object.keys(OPLOG_ACTION_LABELS).map(k =>
      `<option value="${k}"${oplogFilter.action === k ? ' selected' : ''}>${OPLOG_ACTION_LABELS[k]}</option>`
    ).join('');

    let html = `
      <div class="control-panel" style="padding: 14px 20px;">
        <div style="display:flex;flex-wrap:wrap;gap:10px;align-items:center;justify-content:space-between;">
          <div style="font-size:15px;font-weight:600;">操作日志 <span style="color:var(--color-text-dim);font-weight:400;">（共 ${mergedTotal || 0} 条${localCount ? ' · 本机 ' + localCount + ' 条' : ''}）</span></div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <select class="input" style="width:120px;" onchange="oplogFilter.action=this.value;oplogFilter.page=1;loadOpLogs()">
              <option value="">全部动作</option>${actionOptions}
            </select>
            ${isSuperAdminMe() ? `<input class="input" style="width:130px;" placeholder="按管理员筛选" value="${escapeHtml(oplogFilter.admin)}" oninput="oplogFilter.admin=this.value.trim();oplogFilter.page=1;" onchange="loadOpLogs()">` : `<span style="font-size:12px;color:var(--color-text-dim);">仅显示本人操作</span>`}
            <button class="btn btn-sm btn-primary" onclick="loadOpLogs()">查询</button>
          </div>
        </div>
      </div>
      <div class="control-panel" style="margin-top:14px;padding:0 20px;">`;

    if (!mergedLogs.length) {
      html += `<div class="empty-state" style="padding:30px;"><div class="icon">&#128221;</div><div>暂无日志</div></div>`;
    } else {
      html += `<div class="table-scroll oplog-scroll"><table class="data-table oplog-table">
        <thead><tr>
          <th>时间</th><th>操作人</th><th>来源</th><th>操作</th><th>对象</th><th>详情</th>
        </tr></thead><tbody>`;
      mergedLogs.forEach((l, i) => {
        const timeStr = new Date(l.ts).toLocaleString('zh-CN');
        const opName = (l.local && (l.adminUsername === '本机' || !l.adminUsername))
          ? '早期记录（未知操作人）'
          : (l.adminUsername || '-');
        const isUserOp = l.operatorType === 'user' || l.role === 'user';
        const isAuthEv = !isUserOp && (l.operatorType === 'auth' || l.role === '-');
        const roleTag = l.isSuperAdmin
          ? '<span class="oplog-role super">超管</span>'
          : isUserOp
            ? '<span class="oplog-role user" title="选手本人自助操作（非管理员）">用户</span>'
            : isAuthEv
              ? '<span class="oplog-role sys">认证</span>'
              : '<span class="oplog-role">管理</span>';
        const localTag = l.local
          ? '<span class="oplog-local" title="来源：本机浏览器（本地会员/比赛数据）">本机</span>'
          : '';
        const opCell = `<strong>${escapeHtml(opName)}</strong>${roleTag}${localTag}`;
        const targetStr = l.local
          ? `${escapeHtml(l.targetName || '-')}`
          : l.targetUser
            ? `${escapeHtml(l.targetUser.nickname)}${l.targetUser.memberNo ? `（#${String(l.targetUser.memberNo).padStart(7, '0')}）` : ''}`
            : '-';
        const isLocal = !!l.local;
        const srcIp = isLocal ? null : (l.ip || '-');
        const srcChannel = isLocal
          ? '本机浏览器'
          : ({ '管理后台(移动端)': '移动端', '选手端(移动端)': '移动端', '选手端(小程序)': '小程序', '选手端(Web)': 'Web' }[l.channel] || 'Web');
        const srcCell = isLocal
          ? '<span class="oplog-src local">本机</span>'
          : `<div class="oplog-ip">${escapeHtml(srcIp)}</div><span class="oplog-src web" title="${escapeHtml(l.channel || '管理后台(Web)')}">${escapeHtml(srcChannel)}</span>`;
        const detailText = logEntTxt(l.details || l.context || '');
        const preview = detailText.length > 26 ? detailText.slice(0, 26) + '…' : detailText;
        html += `
          <tr>
            <td style="white-space:nowrap;color:var(--color-text-dim);">${timeStr}</td>
            <td>${opCell}</td>
            <td>${srcCell}</td>
            <td><span class="oplog-action">${OPLOG_ACTION_LABELS[l.action] || l.action}</span></td>
            <td class="oplog-target" title="${escapeHtml(targetStr)}">${escapeHtml(targetStr)}</td>
            <td style="max-width:320px;">
              <button class="oplog-detail-btn" onclick="openOpLogDetail(${i})" title="${escapeHtml(detailText)}">${escapeHtml(preview || '查看')}</button>
            </td>
          </tr>`;
      });
      html += `</tbody></table></div>`;
      // 分页（本机日志不计入服务器分页）
      const totalPages = Math.max(1, Math.ceil((data.total || 0) / 50));
      html += `<div style="display:flex;justify-content:center;gap:8px;padding:12px 0;align-items:center;">
        <button class="btn btn-sm" ${oplogFilter.page <= 1 ? 'disabled' : ''} onclick="oplogFilter.page=${Math.max(1, oplogFilter.page - 1)};loadOpLogs()">上一页</button>
        <span style="font-size:13px;color:var(--color-text-dim);">${oplogFilter.page} / ${totalPages}</span>
        <button class="btn btn-sm" ${oplogFilter.page >= totalPages ? 'disabled' : ''} onclick="oplogFilter.page=${Math.min(totalPages, oplogFilter.page + 1)};loadOpLogs()">下一页</button>
      </div>`;
    }
    html += `</div>`;
    mainBody.innerHTML = html;
  } catch (e) {
    mainBody.innerHTML = `<div class="empty-state"><div class="icon">&#128679;</div><div>加载失败：${escapeHtml(e.message || '网络异常')}<br><span style="font-size:12px;color:var(--color-text-dim);">请确认已登录且有查看日志的权限</span></div></div>`;
  }
}

function refreshOpLogs() {
  loadOpLogs();
}

// 操作日志详情弹窗：点击「详情」查看该条日志的完整审计信息
function openOpLogDetail(idx) {
  const l = lastMergedLogs[idx];
  if (!l) { showToast('该条日志不存在或已超出当前页', 'error'); return; }
  const roleBadge = l.isSuperAdmin
    ? '<span class="badge badge-playing">超级管理员</span>'
    : (l.operatorType === 'user' || l.role === 'user')
      ? '<span class="badge badge-pending" title="选手本人自助操作（非管理员）">用户本人</span>'
      : (l.operatorType === 'auth' || l.role === '-')
        ? '<span class="badge badge-pending">认证事件</span>'
        : '<span class="badge badge-registered">管理员</span>';
  const opName = (l.local && (l.adminUsername === '本机' || !l.adminUsername))
    ? '早期记录（未知操作人）'
    : (l.adminUsername || '-');
  const opCell = l.local
    ? `${escapeHtml(opName)} <span class="badge badge-pending" title="来源：本机 = 当前管理后台浏览器本地执行的操作（本地会员数据）">本机</span>`
    : escapeHtml(opName);
  const timeStr = new Date(l.ts).toLocaleString('zh-CN');
  const targetStr = l.local
    ? (l.targetName || '-')
    : (l.targetUser
      ? `${escapeHtml(l.targetUser.nickname || '-')}${l.targetUser.memberNo ? '（#' + String(l.targetUser.memberNo).padStart(7, '0') + '）' : ''}${l.targetUser.username ? ' · ' + escapeHtml(l.targetUser.username) : ''}`
      : '-');
  const detailText = logEntTxt(l.details || l.context || '');
  const sourceLabel = l.local
    ? '<span class="badge badge-pending">本机浏览器</span>'
    : '<span class="badge badge-registered">服务器</span>';
  const actionLabel = OPLOG_ACTION_LABELS[l.action] || l.action;
  const metaHtml = l.meta
    ? `<pre class="oplog-meta">${escapeHtml(JSON.stringify(l.meta, null, 2))}</pre>`
    : '<span style="color:var(--color-text-dim)">无</span>';
  const body = `
    <div class="oplog-detail">
      <div class="oplog-detail-row"><span class="oplog-detail-k">操作 ID</span><span class="oplog-detail-v">${escapeHtml(l.id || '-')}</span></div>
      <div class="oplog-detail-row"><span class="oplog-detail-k">操作时间</span><span class="oplog-detail-v">${escapeHtml(timeStr)}</span></div>
      <div class="oplog-detail-row"><span class="oplog-detail-k">数据来源</span><span class="oplog-detail-v">${sourceLabel}</span></div>
      <div class="oplog-detail-row"><span class="oplog-detail-k">${(l.operatorType === 'user' || l.role === 'user') ? '操作人（用户本人）' : '管理员'}</span><span class="oplog-detail-v">${opCell}</span></div>
      <div class="oplog-detail-row"><span class="oplog-detail-k">角色</span><span class="oplog-detail-v">${roleBadge}</span></div>
      <div class="oplog-detail-row"><span class="oplog-detail-k">IP 地址</span><span class="oplog-detail-v"><code>${escapeHtml(l.ip || '-')}</code></span></div>
      <div class="oplog-detail-row"><span class="oplog-detail-k">访问方式</span><span class="oplog-detail-v">${escapeHtml(l.channel || (l.local ? '本机浏览器' : '管理后台(Web)'))}</span></div>
      <div class="oplog-detail-row"><span class="oplog-detail-k">操作类型</span><span class="oplog-detail-v"><span class="badge badge-pending">${escapeHtml(actionLabel)}</span></span></div>
      <div class="oplog-detail-row"><span class="oplog-detail-k">操作对象</span><span class="oplog-detail-v">${targetStr}</span></div>
      <div class="oplog-detail-row oplog-detail-block"><span class="oplog-detail-k">详情</span><span class="oplog-detail-v">${detailText ? escapeHtml(detailText) : '<span style="color:var(--color-text-dim)">无</span>'}</span></div>
      <div class="oplog-detail-row oplog-detail-block"><span class="oplog-detail-k">用户代理 (UA)</span><span class="oplog-detail-v"><span class="oplog-ua">${escapeHtml(l.ua || '-')}</span></span></div>
      <div class="oplog-detail-row oplog-detail-block"><span class="oplog-detail-k">附加数据</span><span class="oplog-detail-v">${metaHtml}</span></div>
    </div>`;
  showModal({ title: '操作日志详情', size: 'lg', body, footer: '<button class="btn" onclick="closeModal()">关闭</button>' });
}

// =========================================================================
// 超级管理员「敏感操作」二次身份验证（清空数据 / 查看或轮换 API 密钥 / 新增管理员）
//  · 复用服务端一次性特权票据（superTicket）：验证通过后签发，任意一次敏感操作消费后立即焚毁
//  · 任意敏感操作前调用 requireSuperAuth(actionLabel)，resolve 出 { superTicket, via } 供本次请求头携带
//  · 通道验证码 machinery 复用既有 issueChannelCode / verifyChannelCode（用途 'super-privilege'）
// =========================================================================
const LARGE_RECHARGE_THRESHOLD = 1000; // 元，与服务端 sync-server.js 保持一致
const LARGE_TICKET_THRESHOLD = 10;     // 张，与服务端 sync-server.js 保持一致
let superAuthCtx = {
  isSuper: false,
  via: 'email',
  channels: { email: false, phone: false },  // 入口：该渠道是否已绑定（与「更换邮箱 / 更换手机号」同口径）
  ready: { email: false, phone: false },     // 服务是否就绪：决定此刻能否真正收到验证码
  emailMasked: '',
  phoneMasked: '',
  hint: '',
  emailHint: '',
  phoneHint: '',
  busy: false,
  actionLabel: '',
  resolve: null,
  reject: null,
};

// 弹出「超管身份验证」窗；成功 resolve({ superTicket, via })，取消/关闭 reject(new Error)
function requireSuperAuth(actionLabel) {
  return new Promise((resolve, reject) => {
    superAuthCtx.resolve = resolve;
    superAuthCtx.reject = reject;
    superAuthCtx.actionLabel = actionLabel || '执行敏感操作';
    superAuthCtx.busy = false;
    // 拉取当前超管可用渠道（失败则直接失败，由后端二次判定）
    adminApi('/api/admin/super-auth/status').then((data) => {
      superAuthCtx.isSuper = !!data.isSuper;
      superAuthCtx.channels = data.channels || { email: false, phone: false };
      superAuthCtx.ready = data.ready || { email: true, phone: false };
      superAuthCtx.emailMasked = data.emailMasked || '';
      superAuthCtx.phoneMasked = data.phoneMasked || '';
      superAuthCtx.hint = data.hint || '';
      superAuthCtx.emailHint = data.emailHint || '';
      superAuthCtx.phoneHint = data.phoneHint || '';
      if (!superAuthCtx.isSuper) {
        showToast('当前账号不是超级管理员，无法执行该操作', 'error');
        superAuthCancel();
        return;
      }
      // 默认选「已绑定且服务就绪」的渠道；都未就绪时选第一个已绑定的（入口仍在，点获取验证码会给出原因）
      const bound = ['email', 'phone'].filter((k) => superAuthCtx.channels[k]);
      superAuthCtx.via = bound.find((k) => superAuthCtx.ready[k]) || bound[0] || 'email';
      renderSuperAuthModal();
    }).catch((e) => {
      showToast('获取超管验证状态失败：' + (e.message || '网络异常'), 'error');
      superAuthCancel();
    });
  });
}

// 当前所选渠道的收件提示（未绑定时给出替代文案）
function superAuthViaTip(via) {
  const c = superAuthCtx;
  if (via === 'phone') {
    return c.channels.phone ? ('验证码将发送到已绑定手机号 ' + escapeHtml(c.phoneMasked)) : '当前账号未绑定手机号，无法用手机验证身份';
  }
  return c.channels.email ? ('验证码将发送到已绑定邮箱 ' + escapeHtml(c.emailMasked)) : '当前账号未绑定邮箱，无法用邮箱验证身份';
}
// 当前所选渠道「不可用 / 未就绪」的原因（可用时返回 ''）
function superAuthChannelHintText(via) {
  return via === 'phone' ? (superAuthCtx.phoneHint || '') : (superAuthCtx.emailHint || '');
}

function renderSuperAuthModal() {
  const c = superAuthCtx;
  const canEmail = !!c.channels.email; // 入口 = 是否绑定（与「更换邮箱 / 更换手机号」一致，未就绪也保留入口）
  const canPhone = !!c.channels.phone;
  if (!canEmail && !canPhone) {
    showModal({
      title: '🔐 超级管理员身份验证',
      body: `<p class="modal-tip" style="color:var(--color-red);">当前管理员既未绑定邮箱、也未绑定手机号，无法完成身份验证。请先到「系统设置 → 管理员管理」绑定邮箱或手机号后再试。</p>`,
      footer: `<button class="btn" onclick="superAuthCancel()">关闭</button>`,
    });
    return;
  }
  const hintText = superAuthChannelHintText(c.via);
  showModal({
    title: '🔐 超级管理员身份验证',
    body: `
      <p class="modal-tip">即将执行：<b style="color:var(--color-gold);">${escapeHtml(c.actionLabel)}</b>。<br>为保护管理后台安全，需先通过<b>邮箱或手机验证码</b>验证超级管理员身份，验证通过后本次操作方可执行。</p>
      <label class="form-label">验证方式</label>
      <div class="via-chips" id="super_via_box">
        <div class="via-chip${c.via === 'email' ? ' on' : ''}" data-via="email"${canEmail ? ` onclick="setSuperAuthVia('email')"` : ' aria-disabled="true"'}>邮箱验证</div>
        <div class="via-chip${c.via === 'phone' ? ' on' : ''}" data-via="phone"${canPhone ? ` onclick="setSuperAuthVia('phone')"` : ' aria-disabled="true"'}>手机验证</div>
      </div>
      <div id="super_via_tip" class="field-tip">${superAuthViaTip(c.via)}</div>
      <div id="super_via_hint" class="field-tip" style="color:var(--color-orange);margin-top:4px;${hintText ? '' : 'display:none;'}">${escapeHtml(hintText)}</div>
      <div class="code-row" style="margin-top:8px;">
        <input class="input" id="super_code" maxlength="6" placeholder="${c.via === 'phone' ? '手机收到的验证码' : '邮箱收到的验证码'}" autocomplete="one-time-code">
        <button class="btn btn-outline btn-code" type="button" id="super_sendcode" onclick="sendSuperAuthCode()">获取验证码</button>
      </div>
      <div class="code-hint" id="super_hint"></div>
      <div style="font-size:11px;color:var(--color-text-dim);line-height:1.6;">邮箱收码需在「系统设置 → 邮件服务」配置 SMTP；手机收码需已配置短信验证码服务（未接入服务商时可先用「模拟模式」联调）。验证通过签发的身份票据仅本次操作有效（10 分钟内），用后即焚。</div>
    `,
    footer: `
      <button class="btn" onclick="superAuthCancel()">取消</button>
      <button class="btn btn-primary" onclick="verifySuperAuthCode()">验证并继续</button>
    `,
  });
  // 点遮罩关闭时也按取消处理（避免 Promise 永久挂起）
  const ov = document.getElementById('modalOverlay');
  if (ov) ov.addEventListener('click', (e) => { if (e.target.id === 'modalOverlay') superAuthCancel(); });
}

function setSuperAuthVia(via) {
  const c = superAuthCtx;
  const v = via === 'phone' ? 'phone' : 'email';
  if (v === 'phone' && !c.channels.phone) return showToast('当前账号未绑定手机号，无法用手机验证身份', 'warning');
  if (v === 'email' && !c.channels.email) return showToast('当前账号未绑定邮箱，无法用邮箱验证身份', 'warning');
  c.via = v;
  const box = document.getElementById('super_via_box');
  if (box) Array.prototype.forEach.call(box.querySelectorAll('.via-chip'), (el) => {
    el.classList.toggle('on', el.getAttribute('data-via') === v);
  });
  const tip = document.getElementById('super_via_tip');
  if (tip) tip.innerHTML = superAuthViaTip(v);
  const hintEl = document.getElementById('super_via_hint');
  if (hintEl) {
    const h = superAuthChannelHintText(v);
    hintEl.textContent = h;
    hintEl.style.display = h ? '' : 'none';
  }
  const code = document.getElementById('super_code');
  if (code) code.placeholder = v === 'phone' ? '手机收到的验证码' : '邮箱收到的验证码';
  setAdminCodeHint('super_hint', '', '');
}

async function sendSuperAuthCode() {
  const c = superAuthCtx;
  if (c.busy) return;
  const via = c.via === 'phone' ? 'phone' : 'email';
  try {
    const data = await adminApi('/api/admin/super-auth/send-code', { method: 'POST', body: JSON.stringify({ via }) });
    setAdminCodeHint('super_hint', '', '');
    if (data.mock) showToast('（演示模式）验证码已打印到服务器控制台', 'info');
    else showToast('验证码已发送到 ' + (via === 'phone' ? c.phoneMasked : c.emailMasked), 'success');
    startAdminCodeCountdown('super_sendcode');
  } catch (e) {
    const msg = e.message || '发送失败';
    // 常驻在验证码行下方，避免「点了没反应」只能靠一闪而过的 toast
    setAdminCodeHint('super_hint', msg, 'error');
    showToast(msg, 'error');
  }
}

async function verifySuperAuthCode() {
  const c = superAuthCtx;
  if (c.busy) return;
  const via = c.via === 'phone' ? 'phone' : 'email';
  const code = ((document.getElementById('super_code') || {}).value || '').trim();
  if (!code) return showToast(via === 'phone' ? '请输入手机收到的验证码' : '请输入邮箱收到的验证码', 'warning');
  c.busy = true;
  try {
    const data = await adminApi('/api/admin/super-auth/verify', { method: 'POST', body: JSON.stringify({ via, code }) });
    setAdminCodeHint('super_hint', '', '');
    closeModal();
    const r = c.resolve;
    c.resolve = null; c.reject = null; c.busy = false;
    if (r) r({ superTicket: data.superTicket, via: data.via });
  } catch (e) {
    c.busy = false;
    setAdminCodeHint('super_hint', e.message, 'error');
    showToast(e.message || '验证失败', 'error');
  }
}

function superAuthCancel() {
  const c = superAuthCtx;
  if (!c.reject) { closeModal(); return; }
  const r = c.reject;
  c.resolve = null; c.reject = null; c.busy = false;
  closeModal();
  r(new Error('已取消身份验证'));
}

// 数据重置（超管）：清空服务器 + 本机浏览器全部业务数据
function showResetDataConfirm(mode) {
  if (!isSuperAdminMe()) { showToast('仅超级管理员可重置数据', 'warning'); return; }
  const all = mode === 'all';
  showModal({
    title: all ? '完全重置（连管理员一起清）' : '清空业务数据（保留管理员）',
    body: `
      <div style="line-height:1.9;font-size:13px;color:var(--color-text-dim);">
        <p style="color:var(--color-red);font-weight:600;">⚠️ 此操作将<b>永久清除</b>以下内容且无法恢复：</p>
        <p>${all ? '全部' : ''}注册用户及其余额/门票/月票/冠军卡/流水、本地会员、全部比赛与结算结果/排行榜、操作日志、白名单、比赛模板，以及本机浏览器缓存数据。${all ? '<br>管理员列表将清空，服务器回到首次初始化引导页（需重新初始化超级管理员）。' : '<br>当前管理员账号与会话保持不变。'}</p>
        <p>建议先在「报表 / 备份」页做一次完整备份。</p>
      </div>
      <div class="form-group" style="margin-top:10px;">
        <label class="form-label">请输入 <code>RESET</code> 以确认执行</label>
        <input class="input" id="reset_confirm_word" placeholder="输入 RESET" autocomplete="off">
      </div>
    `,
    footer: `
      <button class="btn" onclick="closeModal()">取消</button>
      <button class="btn btn-danger" onclick="doResetClubData('${all ? 'all' : 'business'}')">确认重置</button>
    `,
  });
}
async function doResetClubData(mode) {
  const word = String(document.getElementById('reset_confirm_word').value || '').trim();
  if (word !== 'RESET') { showToast('请先输入 RESET 确认', 'error'); return; }
  // 敏感操作：先通过超级管理员身份验证（邮箱/手机验证码），拿到一次性特权票据
  let superTicket;
  try {
    superTicket = (await requireSuperAuth('清空全部业务数据（不可恢复）')).superTicket;
  } catch (e) { return; }
  closeModal();
  showToast('正在清空数据，请稍候…', 'info');
  try {
    await adminApi('/api/admin/reset-data', { method: 'POST', body: JSON.stringify({ confirm: 'RESET', mode }), headers: { 'x-super-ticket': superTicket } });
    // 清理本机浏览器缓存（business 保留管理员登录态；all 连登录态一并清空回到初始化）
    const keep = mode === 'all' ? null : 'poker_admin_token';
    const keys = ['poker_active_tournament','poker_admin_token','poker_custom_structures','poker_dash_group_state','poker_local_oplogs','poker_members','poker_mine_tx_collapsed','poker_screen_group_state','poker_settings','poker_sync','poker_sync_event','poker_tournament_data','poker_tournament_templates','poker_transactions','poker_user_token','poker_whitelist'];
    keys.forEach(k => { if (k !== keep) { try { localStorage.removeItem(k); } catch (e) { /* ignore */ } } });
    showToast('已清空全部数据，正在刷新…', 'success');
    // 重新加载当前后台地址（管理后台已改为隐藏入口，跳 ./index.html 会 404）；
    // 统一走 reloadNow() 单一出口，保留「整页重载唯一入口」约定
    setTimeout(reloadNow, 800);
  } catch (e) {
    showToast('重置失败：' + (e.message || '网络异常'), 'error');
  }
}

// 系统设置 =======
function renderSettings(headerActions, mainBody) {
  const settings = Store.getSettings();

  headerActions.innerHTML = '';

  mainBody.innerHTML = `
    <div class="settings-section" style="border:1px solid rgba(224,99,111,0.45);">
      <h3 style="color:var(--color-red);">⚠️ 数据维护（清空全部数据 / 初始化）</h3>
      <div style="font-size:13px;color:var(--color-text-dim);line-height:1.8;margin-bottom:10px;">
        适用于测试环境清场或误操作后重新初始化。执行前请先「报表 / 备份」页做一次完整备份，操作<b>不可撤销</b>。<br>
        <b>清空业务数据</b>：注册用户、全部流水、会员、比赛与结算快照、操作日志、本地浏览器数据（含会员/流水/比赛/白名单/模板）全部清除，<b>保留当前管理员账号</b>与服务器配置。<br>
        <b>完全重置</b>：在上一项基础上连管理员列表一并清空，服务器回到「首次初始化」引导状态。
      </div>
      <div style="display:flex;gap:10px;flex-wrap:wrap;">
        <button class="btn btn-danger" onclick="showResetDataConfirm('business')">清空业务数据（保留管理员）</button>
        <button class="btn btn-danger" onclick="showResetDataConfirm('all')">完全重置（连管理员一起清）</button>
      </div>
    </div>
    <div class="settings-section">
      <h3>俱乐部信息</h3>
      <div class="form-row">
        <div class="form-group">
          <label class="form-label">俱乐部名称</label>
          <input class="input" id="set_clubName" value="${escapeAttr(settings.clubName)}">
        </div>
      </div>
      <div class="form-row">
        <div class="form-group">
          <label class="form-label">自定义 Logo（登录 / 注册页与顶栏品牌位）</label>
          <div style="display:flex;align-items:center;gap:14px;flex-wrap:wrap;">
            <div id="set_logoPreview" style="width:64px;height:64px;border-radius:16px;display:flex;align-items:center;justify-content:center;background:var(--color-bg-2);border:1px solid var(--color-border);overflow:hidden;font-size:30px;">&#127183;</div>
            <div style="display:flex;flex-direction:column;gap:8px;">
              <div style="display:flex;gap:8px;flex-wrap:wrap;">
                <button type="button" class="btn btn-sm" onclick="document.getElementById('set_logoFile').click()">&#128247; 上传图片</button>
                <button type="button" class="btn btn-sm" onclick="clearClubLogo()">清除</button>
              </div>
              <input class="input" id="set_logoText" placeholder="或输入 emoji / 1-2 个字（如 🃏）" maxlength="20" style="width:230px;" oninput="onLogoTextInput()">
              <input type="file" id="set_logoFile" accept="image/*" style="display:none;" onchange="handleLogoFile(this)">
            </div>
          </div>
          <div class="bulk-hint" style="margin-top:6px;line-height:1.6;">不设置则使用默认俱乐部图标。图片会压缩至 ≤300KB（方形效果最佳）；保存「俱乐部信息」时一并同步到服务器，选手端与大屏即时生效。</div>
        </div>
      </div>
      <div class="form-row">
        <div class="form-group">
          <label class="form-label">门票价格（¥ / 张）</label>
          <input class="input" type="number" id="set_ticketPrice" min="1" value="${settings.ticketPrice > 0 ? settings.ticketPrice : 100}">
          <div class="bulk-hint" style="margin-top: 6px;">票制体系：选手用余额按此价格兑换门票；报名 / Rebuy / Addon 均按门票张数结算，入场费金额 = 门票数 × 门票价。保存后同步至服务器（选手端兑换也按此价格）。</div>
        </div>
        <div class="form-group">
          <label class="form-label">门票余额换算提示</label>
          <div class="bulk-hint" style="padding-top: 8px;">选手端「我的」页面可用余额兑换门票，兑换后即可自助报名参赛。</div>
        </div>
      </div>
      <div style="margin-top: 12px; display: flex; gap: 10px; flex-wrap: wrap; align-items: center;">
        <button class="btn btn-primary" onclick="saveClubInfo()">&#128190; 保存俱乐部信息</button>
        <span style="font-size:12px;color:var(--color-text-dim);">仅保存本卡片（俱乐部名称 / 门票价）并同步到服务器，不影响「本机服务地址」等其它设置。</span>
      </div>
    </div>

    <div class="settings-section">
      <h3>&#128273; API 密钥（公网 / 局域网鉴权）</h3>
      <div style="font-size:13px;color:var(--color-text-dim);line-height:1.8;margin-bottom:10px;">
        小程序与网页端访问服务器必须携带此密钥，未带或错误的请求一律返回 <code style="background:var(--color-bg-2);padding:1px 5px;border-radius:4px;">401</code>。本地局域网同样强制校验（无密钥 = 无法连接）。服务器已自动生成并启用密钥；<b>轮换后请同步到小程序</b>（<code style="background:var(--color-bg-2);padding:1px 5px;border-radius:4px;">wechat-poker/config.js</code> 的 <code style="background:var(--color-bg-2);padding:1px 5px;border-radius:4px;">API_KEY</code>）；网页端（后台 / 选手端 / 大屏）由服务器自动注入，无需手动配置。
      </div>
      <div id="apiKeyViewer" style="background:var(--color-bg-2);border:1px solid var(--color-border);border-radius:8px;padding:12px;font-family:monospace;word-break:break-all;color:var(--color-gold);">🔒 API 密钥已加密存储于服务器。点击「刷新查看」或「生成新密钥」需先通过超级管理员身份验证（邮箱 / 手机验证码）。</div>
      <div style="margin-top:10px;display:flex;gap:10px;flex-wrap:wrap;align-items:center;">
        <button class="btn btn-primary" onclick="refreshApiKey()">&#128279; 刷新查看</button>
        <button class="btn btn-gold" onclick="generateApiKey()">生成新密钥 / 轮换</button>
        <button class="btn" onclick="copyApiKey()">复制</button>
      </div>
    </div>

    <div class="settings-section">
      <h3>&#128276; 大额操作告警（超管）</h3>
      <div style="font-size:13px;color:var(--color-text-dim);line-height:1.8;margin-bottom:10px;">
        开启后，发生<b>大额充值</b>或<b>大额发放门票 / 月票 / 冠军卡</b>时，系统立即向全部超级管理员已绑定的<b>邮箱 / 手机号</b>发送告警（邮件需先在「邮件服务」配置 SMTP，短信需先启用「短信验证码服务」）。<br>
        <b>开启本功能无需身份验证；关闭本功能或修改阈值，需先通过超级管理员身份验证（邮箱 / 手机验证码）。</b>
      </div>
      <div id="loaPanel" style="color:var(--color-text-dim);">加载中…</div>
      <div style="margin-top:10px;display:flex;gap:10px;flex-wrap:wrap;align-items:center;">
        <button class="btn btn-primary" onclick="saveLargeOpAlertConfig()">&#128190; 保存</button>
        <button class="btn" onclick="loadLargeOpAlertPanel()">刷新</button>
      </div>
    </div>

    <div class="settings-section">
      <h3>🏆 赛季管理（分赛季积分排名）</h3>
      <div style="font-size:13px;color:var(--color-text-dim);line-height:1.8;margin-bottom:10px;">
        把比赛按时间划分为不同赛季，每场比赛按<b>结束时间</b>归属赛季；「榜单排名」页可按赛季查看各榜单（每个赛季为一个积分计算周期）。<br>
        <b>段位始终按终身累计积分</b>计算，不随赛季重置；赛季只影响「榜单排名」的统计口径。
      </div>
      <div id="seasonPanel" style="color:var(--color-text-dim);">加载中…</div>
      <div style="margin-top:10px;display:flex;gap:10px;flex-wrap:wrap;align-items:center;">
        <button class="btn btn-primary" onclick="openSeasonModal()">＋ 新建赛季</button>
        <button class="btn" onclick="loadSeasonPanel()">刷新</button>
        <span style="font-size:12px;color:var(--color-text-dim);">不在任何赛季区间内的比赛（休赛期）积分归入「默认赛季」或「未归类」。</span>
      </div>
    </div>

    <div class="settings-section">
      <h3>🛡 防刷分机制（反作弊）</h3>
      <div style="font-size:13px;color:var(--color-text-dim);line-height:1.8;margin-bottom:10px;">
        开启后，命中规则的比赛<b>不计入奖励积分</b>（内置积分与自定义积分 / 独立榜单都不计），
        但<b>门票 / 月票 / 冠军卡等实物奖励照常发放</b>，参赛 / 进圈 / 冠军等战绩也照常统计——避免误伤正常发奖。<br>
        被拦截的记录会写在该选手的「历史成绩」里（标注原因），管理后台的「榜单排名」「选手档案」也能看到。
      </div>
      <label class="form-label" style="display:flex;align-items:center;gap:8px;margin-bottom:12px;">
        <input type="checkbox" id="af_enabled"> 开启防刷分机制
      </label>
      <div id="afFields">
        <div class="form-row">
          <div class="form-group">
            <label class="form-label">① 时间窗（分钟）</label>
            <input class="input" type="number" id="af_windowMinutes" min="0" max="1440" placeholder="30">
          </div>
          <div class="form-group">
            <label class="form-label">① 窗口内最多计入积分的场次</label>
            <input class="input" type="number" id="af_maxConcurrent" min="0" max="100" placeholder="2">
          </div>
        </div>
        <div class="form-row">
          <div class="form-group">
            <label class="form-label">② 单场时长下限（分钟）</label>
            <input class="input" type="number" id="af_minDurationMinutes" min="0" max="1440" placeholder="10">
          </div>
          <div class="form-group">
            <label class="form-label">③ 单场最低参赛人数</label>
            <input class="input" type="number" id="af_minPlayers" min="0" max="100" placeholder="3">
          </div>
          <div class="form-group">
            <label class="form-label">④ 24 小时内最多计入积分的夺冠次数（0 = 不限）</label>
            <input class="input" type="number" id="af_maxWinsPerDay" min="0" max="100" placeholder="0">
          </div>
        </div>
        <div id="afRules" style="font-size:12px;color:var(--color-text-dim);line-height:1.9;margin-top:4px;"></div>
        <div style="font-size:12px;color:var(--color-text-dim);line-height:1.8;margin-top:6px;">
          说明：把某一项填 <b>0</b> 表示<b>不检查</b>该项规则。修改本机制需超级管理员二次身份验证（首次开启免验证）。
        </div>
      </div>
      <div style="margin-top:12px;display:flex;gap:10px;flex-wrap:wrap;align-items:center;">
        <button class="btn btn-primary" onclick="saveAntiFarm()">&#128190; 保存防刷分设置</button>
        <button class="btn" onclick="loadAntiFarmPanel()">刷新</button>
      </div>
    </div>

    <div class="settings-section">
      <h3>📢 通知（公告）</h3>
      <div style="font-size:13px;color:var(--color-text-dim);line-height:1.8;margin-bottom:10px;">
        开启后，<b>已登录的注册用户</b>每次打开小程序会看到此弹窗通知；关闭则完全不弹。<br>
        支持 <b>emoji 表情</b>、<b>多行排版</b>（换行按原样展示，不会被吞）、<b>插入图片</b>（可直接 Ctrl+V 粘贴截图）与 <b>上传 Word / PDF / Excel 等附件</b>，小程序弹窗内可点击预览。
      </div>
      <label class="form-label" style="display:flex;align-items:center;gap:8px;margin-bottom:10px;">
        <input type="checkbox" id="notice_enabled"> 开启通知弹窗
      </label>
      <div class="form-row">
        <div class="form-group">
          <label class="form-label">通知标题</label>
          <input class="input" id="notice_title" placeholder="如：本周赛事安排（留空则显示「通知」）" maxlength="60">
        </div>
      </div>
      <div class="form-group">
        <label class="form-label">通知内容（支持换行与 emoji）</label>
        <textarea id="notice_content" rows="5" placeholder="输入要通知注册用户的内容（支持换行；Ctrl+V 可直接粘贴截图）" onpaste="onNoticePaste(event)" style="width:100%;min-height:110px;padding:8px 10px;border-radius:8px;border:1px solid var(--color-border);background:var(--color-bg-2);color:var(--color-text);font-family:inherit;font-size:13px;line-height:1.6;resize:vertical;"></textarea>
        <div id="noticeEmojiBar" style="display:flex;flex-wrap:wrap;gap:4px;margin-top:6px;"></div>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:6px;">
        <button class="btn btn-sm" onclick="document.getElementById('noticeImgInput').click()">&#128444; 插入图片</button>
        <input type="file" id="noticeImgInput" accept="image/*" style="display:none" onchange="uploadNoticeImage(this)">
        <button class="btn btn-sm" onclick="document.getElementById('noticeFileInput').click()">&#128206; 上传附件（Word / PDF / Excel…）</button>
        <input type="file" id="noticeFileInput" accept=".pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt,.csv,.zip" style="display:none" onchange="uploadNoticeFile(this)">
        <span style="font-size:12px;color:var(--color-text-dim);">单个文件 ≤ 10MB；图片最多 9 张，附件最多 9 个</span>
      </div>
      <div id="noticeAssets" style="margin-top:10px;"></div>
      <div style="margin-top:12px;display:flex;gap:10px;flex-wrap:wrap;align-items:center;">
        <button class="btn btn-primary" onclick="saveNotice()">&#128190; 保存通知</button>
        <button class="btn" onclick="previewNotice()">&#128065; 预览弹窗效果</button>
        <button class="btn" onclick="loadNoticePanel()">刷新</button>
        <span id="noticeMeta" style="font-size:12px;color:var(--color-text-dim);"></span>
      </div>
    </div>

    <div class="settings-section">
      <h3>✉️ 批量邮件通知</h3>
      <div style="font-size:13px;color:var(--color-text-dim);line-height:1.8;margin-bottom:10px;">
        组织活动 / 赛事时，可<b>勾选多位注册用户</b>（须已绑定邮箱）一次群发通知邮件；逐封发送，互不可见收件人。<br>
        发送结果与操作人会记入「操作日志」。需先在下方「📧 邮件服务(SMTP)」配置并启用。
      </div>
      <div style="display:flex;gap:10px;flex-wrap:wrap;align-items:center;">
        <button class="btn btn-primary" onclick="showBulkEmailModal()">✉️ 选择用户并发送</button>
        <span style="font-size:12px;color:var(--color-text-dim);">收件人默认全选，可搜索过滤后逐个勾选。</span>
      </div>
    </div>

    <div class="settings-section">
      <h3>本机服务地址</h3>
      <div class="form-row">
        <div class="form-group">
          <label class="form-label">服务器地址 (WebSocket)</label>
          <input class="input" id="set_syncServer" value="${escapeAttr(settings.syncServer)}" placeholder="${escapeAttr(Store.deriveSyncServer(''))}">
          <div style="font-size: 12px; color: var(--color-text-dim); margin-top: 4px;">留空 = 自动跟随当前页面地址（<code>${escapeAttr(Store.deriveSyncServer(''))}</code>）。本机运行程序后本机即服务器，一般无需手动填写；仅当需连接另一台主机时输入其地址（如 ws://192.168.1.100:9090）。</div>
        </div>
      </div>
      <div class="form-row">
        <div class="form-group">
          <label class="form-label">
            <input type="checkbox" id="set_autoSync" ${settings.autoSync ? 'checked' : ''}> 自动连接同步服务器
          </label>
        </div>
        <div class="form-group">
          <label class="form-label">
            <input type="checkbox" id="set_soundEnabled" ${settings.soundEnabled !== false ? 'checked' : ''}> 声音提醒（本机，含大屏）
          </label>
          <div style="display:flex;gap:8px;align-items:center;margin-top:8px;flex-wrap:wrap;">
            <span style="font-size:13px;">提示音</span>
            <select class="input" id="set_soundType" style="width:180px;">${SOUND_TYPE_OPTIONS.map(([v, l]) => `<option value="${v}"${(settings.soundType || 'ding') === v ? ' selected' : ''}>${l}</option>`).join('')}</select>
          </div>
          <div class="bulk-hint" style="margin-top:6px;line-height:1.8;">开启后：<b>每个级别 / 休息的最后 5 秒</b>每秒响一次所选提示音，同时<b>大屏倒计时数字冒红并抖动</b>；升盲、休息结束另有提示音。点下方「🔔 试听提醒声音」可预听当前选择。</div>
        </div>
      </div>
      <div style="margin-top: 12px; display: flex; gap: 10px; flex-wrap: wrap;">
        <button class="btn btn-primary" onclick="saveSettings()">保存本机设置</button>
        <button class="btn btn-gold" onclick="testSoundAlert()">🔔 试听提醒声音</button>
        <button class="btn" onclick="testSyncConnection()">测试连接</button>
        ${settings.autoSync ? '<button class="btn btn-danger" onclick="disconnectSync()">断开连接</button>' : ''}
      </div>
      <div style="margin-top: 12px; color: var(--color-text-dim); font-size: 13px;">
        提示：本软件启动后本机即为服务器。在同一局域网内的设备上打开大屏页面（<code style="background: var(--color-bg-2); padding: 2px 6px; border-radius: 4px;">http://本机IP:9090/screen.html</code>）即可投屏展示。<br>
        若此处显示连接失败，请依次排查：① 确认本机已启动 PokerClub / <code style="background: var(--color-bg-2); padding: 2px 6px; border-radius: 4px;">node server/sync-server.js</code>；② 端口 9090 被占用时程序会自动改用相邻端口，请以启动窗口里打印的实际端口为准；③ 局域网连接不上请检查 Windows 防火墙是否放行（首次启动会弹窗，请点「允许访问」）；④ 服务器地址请勿填 localhost（填 <code style="background: var(--color-bg-2); padding: 2px 6px; border-radius: 4px;">ws://127.0.0.1:9090</code> 或本机局域网 IP）。
      </div>
    </div>

    <div class="settings-section">
      <h3>选手端（扫码注册 / 登录 / 自助报名）</h3>
      <div style="margin-top: 8px; display: flex; gap: 10px; flex-wrap: wrap;">
        <button class="btn btn-gold" onclick="showQRRegisterModal()">&#128279; 显示注册二维码</button>
      </div>
      <div style="margin-top: 12px; color: var(--color-text-dim); font-size: 13px; line-height: 1.8;">
        选手通过手机扫码即可注册账号、登录并自助报名参赛（报名使用门票：余额可兑换门票，Rebuy / Addon 同样扣门票，自动安排桌位）。<br>
        选手端地址（同一局域网内手机可访问）：<br>
        <code id="playerUrlCode" style="background: var(--color-bg-2); padding: 2px 6px; border-radius: 4px;">获取中…</code>
      </div>
    </div>

    <div class="settings-section">
      <h3>本机数据导入导出（离线兜底）</h3>
      <div style="font-size:12px;color:var(--color-text-dim);line-height:1.8;margin-bottom:8px;">
        范围仅限<strong>本浏览器</strong>的本地数据（比赛 / 本地会员 / 本地流水 / 设置），用于换机或误操作兜底，
        <b>不含</b>服务器上的线上注册用户与管理员。服务器级完整备份 / 迁移 / 定时自动备份请使用下方「完整备份 / 恢复」。<br>
        <b>导出 / 导入 / 清空 均需先通过超级管理员身份验证（邮箱 / 手机验证码）；操作会记入本机操作日志。</b>
      </div>
      <div style="display: flex; gap: 10px; flex-wrap: wrap;">
        <button class="btn" onclick="exportData()">导出本机数据</button>
        <button class="btn" onclick="document.getElementById('importFile').click()">导入本机数据</button>
        <input type="file" id="importFile" accept=".json" style="display: none" onchange="importData(event)">
        <button class="btn btn-danger" onclick="confirmClearData()">清空本机数据</button>
      </div>
    </div>

    <div class="settings-section">
      <h3>完整备份 / 恢复（服务器迁移）</h3>
      <div id="backupPanel" style="color:var(--color-text-dim);">加载中…</div>
    </div>

    <div class="settings-section">
      <h3>流水报表（超管 · 定时导出）</h3>
      <div id="reportPanel" style="color:var(--color-text-dim);">加载中…</div>
    </div>

    <div class="settings-section" id="emailSection" style="display:${isSuperAdminMe() ? 'block' : 'none'};border:1px solid rgba(79,70,229,0.4);">
      <h3>📧 邮件服务（SMTP）</h3>
      <div style="font-size:12px;color:var(--color-text-dim);line-height:1.8;margin-bottom:8px;">
        用于：注册邮箱验证码验证、邮箱找回密码、余额消费即时通知、定时把报表邮件发给管理员、用户订阅的周 / 月报摘要。<br>
        兼容任意标准 SMTP（QQ / 163 / 阿里云 DirectMail / 腾讯云 SES 等）。密码仅保存在服务器，留空表示不修改。<br>
        <b>开启本功能无需身份验证；已开启后再关闭或修改参数，需先通过超级管理员身份验证（邮箱 / 手机验证码）。</b>
      </div>
      <div id="emailPanel" style="color:var(--color-text-dim);">加载中…</div>
    </div>
    </div>

    <div class="settings-section" id="smsSection" style="display:${isSuperAdminMe() ? 'block' : 'none'};border:1px solid rgba(240,192,64,0.4);">
      <h3>📱 短信验证码服务（SMS）</h3>
      <div style="font-size:12px;color:var(--color-text-dim);line-height:1.8;margin-bottom:8px;">
        用于：<b>手机验证码注册 / 快速登录 / 忘记密码</b>、<b>绑定与更换手机号</b>（两次验证，与邮箱流程一致）。<br>
        手机号与邮箱<b>互补</b>：可用「已绑定邮箱」的验证码更换手机号，也可用「已绑定手机号」的验证码更换邮箱。<br>
        尚未对接接码平台时，先用<b>模拟模式</b>联调（验证码不会真实发送，可在下方「模拟发件箱」查看）；接入任意平台时选<b>自定义 Webhook</b> 并填接口地址即可。<br>
        <b>开启本功能无需身份验证；已开启后再关闭或修改参数，需先通过超级管理员身份验证（邮箱 / 手机验证码）。</b><br>
        启用并配置完成后，「超级管理员身份验证」窗除邮箱验证码外，还会提供<b>手机验证码</b>渠道（两者任选其一）。
      </div>
      <div id="smsPanel" style="color:var(--color-text-dim);">加载中…</div>
    </div>

    <div class="settings-section" id="rechargeSection" style="display:${isSuperAdminMe() ? 'block' : 'none'};border:1px solid rgba(46,204,113,0.4);">
      <h3>💰 充值 / 支付（超管）</h3>
      <div style="font-size:12px;color:var(--color-text-dim);line-height:1.8;margin-bottom:8px;">
        开启后，选手端（web / 小程序）「我的」页出现<b>余额充值</b>入口；关闭则入口隐藏且服务端拒绝下单。<br>
        支付渠道：<b>微信支付 / 支付宝</b>。当前为<b>模拟支付流程</b>（下单 → 模拟支付成功 → 到账记账），对接微信/支付宝接口后，字段按模板填好即可切换为真实收银台。<br>
        <b>开启本功能无需身份验证；已开启后再关闭或修改参数，需先通过超级管理员身份验证（邮箱 / 手机验证码）。</b>
      </div>
      <div id="rechargePanel" style="color:var(--color-text-dim);">加载中…</div>
    </div>

    <div class="settings-section" id="notifySection" style="display:${isSuperAdminMe() ? 'block' : 'none'};">
      <h3>📬 订阅邮件（用户周 / 月报摘要）</h3>
      <div style="font-size:12px;color:var(--color-text-dim);line-height:1.8;margin-bottom:8px;">
        开启后，在「会员管理」为指定用户设置订阅频率（每周 / 每月），系统将按频率自动把账户余额、门票与近期流水摘要发送到其邮箱。<br>
        需先配置并启用「邮件服务(SMTP)」。
      </div>
      <div id="notifyPanel" style="color:var(--color-text-dim);">加载中…</div>
    </div>

    <div class="settings-section">
      <h3>管理员管理</h3>
      <div style="margin-bottom: 10px; color: var(--color-text-dim); font-size: 13px;">
        首个账号为超级管理员（Owner），可新增/删除管理员、重置他人密码；普通管理员仅可修改自己的密码。
      </div>
      <div id="adminListContainer" style="margin-bottom: 12px;"><span style="color: var(--color-text-dim);">加载中…</span></div>
      <button class="btn btn-primary" id="addAdminBtn" onclick="showAddAdminModal()" style="display:none;">+ 新增管理员</button>
    </div>

    <div class="settings-section">
      <h3>&#127942; 自定义积分类型（独立榜单）</h3>
      <div style="font-size:12px;color:var(--color-text-dim);line-height:1.8;margin-bottom:10px;">
        用于「大师积分」这类<b>独立于积分榜</b>的排行：在<b>建赛 → 奖励明细</b>点「添加积分列（独立榜单）」选择或新建类型，按名次发放；<br>
        完赛后自动累计到该类型的<b>独立榜单</b>（同样支持按赛季筛选），<b>不写资产流水、不影响段位</b>。停用后选手端不再显示该榜单入口，但历史数据保留。
      </div>
      <div id="scoreTypesPanel" style="color:var(--color-text-dim);">加载中…</div>
      <div style="margin-top:10px;">
        <button class="btn btn-sm" onclick="promptAddScoreType()">+ 新建积分类型</button>
      </div>
    </div>
  `;

  // 异步填充选手端地址（服务器自动识别局域网 IP）
  fillPlayerUrlDisplay();
  loadClubLogo();
  loadAdminList();
  renderTaskPanels();
  loadSeasonPanel();
  loadNoticePanel();
  loadScoreTypesPanel();
  loadAntiFarmPanel();
  if (isSuperAdminMe()) {
    loadEmailPanel();
    loadSmsPanel();
    loadRechargePanel();
    loadNotifyPanel();
    loadLargeOpAlertPanel();
  }
}

// ===== 选手风采（相册式展示：照片 / 标签 / 名称 / 口号 / 夺冠赛事） =====
window._showcase = { enabled: false, items: [], loaded: false };
let _scPhotoDraft = '';
let _scVideoDraft = '';
// 视频播放样式 / 展示方式（后台可配）：auto=进入自动播放、click=封面点击播放；loop 循环；muted 静音
let _scVideoMode = 'auto';
let _scVideoLoop = false;
let _scVideoMuted = false;
let _scEditIndex = -1;
// 后台 <img>/<video> 无法带 X-API-Key 头 → 站内素材地址补 ?apikey=（草稿存的是干净地址，仅展示时加 key）
function scMediaUrl(u) {
  const s = String(u || '');
  const k = (typeof window !== 'undefined' && window.__POKER_API_KEY__) || '';
  if (!s || !k || s.indexOf('/api/') !== 0) return s;
  return s + (s.indexOf('?') >= 0 ? '&' : '?') + 'apikey=' + encodeURIComponent(k);
}
// 站内素材（/api/notice-file/...）补 apikey：照片迁移为文件地址后，后台 <img>/<video> 直连需带 key 才能通过鉴权网关
function scMediaUrl(u) {
  const s = String(u || '');
  if (!s || s.charAt(0) !== '/' || s.indexOf('apikey=') >= 0) return s;
  const key = (typeof window !== 'undefined' && window.__POKER_API_KEY__) || '';
  if (!key) return s;
  return s + (s.indexOf('?') >= 0 ? '&' : '?') + 'apikey=' + encodeURIComponent(key);
}

function renderShowcase(headerActions, mainBody) {
  headerActions.innerHTML = `<button class="btn btn-primary" onclick="openShowcaseEditor()">＋ 新增选手</button>`;
  mainBody.innerHTML = `
    <div class="settings-section" style="border:1px solid rgba(127,90,240,0.45);">
      <h3>🌟 选手风采栏目开关</h3>
      <label class="form-label" style="display:flex;align-items:center;gap:10px;margin-bottom:8px;">
        <input type="checkbox" id="showcaseEnabled" onchange="onShowcaseToggle()"> 在选手端 web / 小程序展示「风采」栏目
      </label>
      <div class="bulk-hint" style="line-height:1.7;">开启后，选手端小程序底部导航与网页端顶部导航出现「风采」入口，展示选手照片、标签、口号与荣誉；关闭则完全隐藏（数据保留，随时可再开启）。</div>
    </div>
    <div id="showcaseGrid" style="margin-top:16px;color:var(--color-text-dim);">加载中…</div>
  `;
  loadShowcase();
}

async function loadShowcase() {
  try {
    const res = await adminApi('/api/admin/showcase');
    window._showcase = {
      enabled: !!res.enabled,
      items: Array.isArray(res.items) ? res.items : [],
      loaded: true,
    };
  } catch (e) {
    showToast('选手风采加载失败：' + (e.message || '请检查网络'), 'error');
    window._showcase = { enabled: false, items: [], loaded: true };
  }
  const chk = document.getElementById('showcaseEnabled');
  if (chk) chk.checked = !!window._showcase.enabled;
  renderShowcaseGrid();
}

function _scTagsHtml(tags) {
  const arr = Array.isArray(tags) ? tags : [];
  return arr.length
    ? `<div class="sc-admin-tags">${arr.map(t => `<span class="sc-admin-tag">${escapeHtml(t)}</span>`).join('')}</div>`
    : '';
}

// 风采照片加载失败（文件缺失/迁移异常）→ 用占位图替换，避免出现黑框
function scPhotoErr(img) {
  try {
    img.insertAdjacentHTML('afterend', '<div class="sc-admin-photo sc-admin-fallback">🖼</div>');
    img.remove();
  } catch (e) { try { img.style.display = 'none'; } catch (e2) {} }
}
function renderShowcaseGrid() {
  const box = document.getElementById('showcaseGrid');
  if (!box) return;
  const items = window._showcase.items || [];
  if (!items.length) {
    box.innerHTML = `<div class="empty-state">
      <div class="icon">🌟</div><div class="title">还没有选手风采</div>
      <div class="sc-admin-empty-tip">点击右上角「新增选手」，上传照片并填写标签、口号与荣誉。</div>
      <button class="btn btn-primary" onclick="openShowcaseEditor()">＋ 新增选手</button>
    </div>`;
    return;
  }
  box.innerHTML = `<div class="sc-admin-grid">${items.map((it, i) => {
    const isImg = /^(data:image\/|\/api\/|https?:\/\/)/.test(it.photo || '');
    const achs = (it.achievements || []).map(a => `<div class="sc-admin-ach">🏆 ${escapeHtml(a)}</div>`).join('');
    return `<article class="sc-admin-card">
      ${(it.video && String(it.video).indexOf('/api/notice-file/') === 0) ? '<span class="sc-admin-video-badge">🎬 视频</span>' : ''}
      ${isImg
        ? `<img class="sc-admin-photo" src="${scMediaUrl(it.photo)}" alt="" onerror="scPhotoErr(this)">`
        : `<div class="sc-admin-photo sc-admin-fallback">${it.photo ? escapeHtml(it.photo) : '🃏'}</div>`}
      <div class="sc-admin-body">
        <h4 class="sc-admin-name">${escapeHtml(it.name || '未命名选手')}</h4>
        ${it.video ? `<div class="sc-style-tag">${it.videoMode === 'click' ? '🖼 封面点击播放' : '▶ 进入自动播放'}${it.videoLoop ? ' · 循环' : ''}${it.videoMuted ? ' · 静音' : ''}</div>` : ''}
        ${_scTagsHtml(it.tags)}
        ${it.slogan ? `<p class="sc-admin-slogan">“${escapeHtml(it.slogan)}”</p>` : ''}
        ${achs}
        <div class="sc-admin-actions">
          <button class="btn btn-sm" onclick="openShowcaseEditor(${i})">编辑</button>
          <button class="btn btn-sm btn-danger" onclick="removeShowcaseItem(${i})">删除</button>
        </div>
      </div>
    </article>`;
  }).join('')}</div>`;
}

async function onShowcaseToggle() {
  const chk = document.getElementById('showcaseEnabled');
  window._showcase.enabled = !!(chk && chk.checked);
  await persistShowcase('栏目已' + (window._showcase.enabled ? '开启' : '关闭'));
}

async function persistShowcase(okMsg) {
  try {
    await adminApi('/api/admin/showcase', {
      method: 'POST',
      body: JSON.stringify({ enabled: !!window._showcase.enabled, items: window._showcase.items }),
    });
    if (okMsg) showToast(okMsg, 'success');
  } catch (e) {
    showToast('保存失败：' + (e.message || '请检查网络'), 'error');
  }
}

function openShowcaseEditor(index) {
  _scEditIndex = (typeof index === 'number' && index >= 0) ? index : -1;
  const it = _scEditIndex >= 0 ? (window._showcase.items[_scEditIndex] || {}) : {};
  // GET 下发的站内素材地址带 ?apikey=，回写草稿时剥掉（apikey 会轮换，不该持久化）
  _scPhotoDraft = String(it.photo || '').split('?')[0];
  // 视频存的是站内素材地址；去掉 apikey 查询串再回写（apikey 会轮换，不该持久化）
  _scVideoDraft = String(it.video || '').split('?')[0];
  _scVideoMode = it.videoMode === 'click' ? 'click' : 'auto';
  _scVideoLoop = !!it.videoLoop;
  _scVideoMuted = !!it.videoMuted;
  const preview = _scPhotoDraft && /^(data:image\/|\/api\/|https?:\/\/)/.test(_scPhotoDraft)
    ? `<img src="${scMediaUrl(_scPhotoDraft)}" style="width:100%;height:100%;object-fit:cover;">`
    : `<span style="font-size:44px;">${_scPhotoDraft ? escapeHtml(_scPhotoDraft) : '🖼'}</span>`;
  showModal({
    title: _scEditIndex >= 0 ? '编辑选手风采' : '新增选手风采',
    size: 'lg',
    body: `
      <div class="form-row">
        <div class="form-group" style="flex:0 0 180px;">
          <label class="form-label">选手照片</label>
          <div id="scPhotoBox" onclick="document.getElementById('scPhotoFile').click()" style="width:180px;height:180px;border-radius:14px;overflow:hidden;display:flex;align-items:center;justify-content:center;background:var(--color-bg-2);border:1px dashed var(--color-border);cursor:pointer;">${preview}</div>
          <div style="display:flex;gap:8px;margin-top:8px;">
            <button type="button" class="btn btn-sm" onclick="document.getElementById('scPhotoFile').click()">上传照片</button>
            <button type="button" class="btn btn-sm" onclick="clearShowcasePhoto()">清除</button>
          </div>
          <input type="file" id="scPhotoFile" accept="image/*" style="display:none;" onchange="handleShowcasePhoto(this)">
        </div>
        <div class="form-group" style="flex:1;">
          <label class="form-label">选手名称</label>
          <input class="input" id="sc_name" maxlength="40" value="${escapeAttr(it.name || '')}" placeholder="如：陈小天 / 阿凯">
          <label class="form-label" style="margin-top:12px;">标签（逗号分隔，最多 8 个）</label>
          <input class="input" id="sc_tags" value="${escapeAttr((it.tags || []).join('，'))}" placeholder="如：常胜将军，激进派，女pro">
          <label class="form-label" style="margin-top:12px;">口号 / 签名</label>
          <input class="input" id="sc_slogan" maxlength="80" value="${escapeAttr(it.slogan || '')}" placeholder="一句话展示选手风格">
        </div>
      </div>
      <div class="form-group">
        <label class="form-label">荣誉 / 夺冠赛事（每行一条）</label>
        <textarea class="input" id="sc_achievements" rows="4" placeholder="如：2026 夏季大师赛冠军&#10;2026 周赛三连冠">${escapeHtml((it.achievements || []).join('\n'))}</textarea>
      </div>
      <div class="form-group">
        <label class="form-label">风采视频（选填 · 与照片可同时存在，选手端优先展示视频）</label>
        <div class="sc-admin-video">
          <div class="sc-admin-video-preview" id="scVideoBox"></div>
          <div class="sc-admin-video-btns">
            <button type="button" class="btn btn-sm" onclick="document.getElementById('scVideoFile').click()">&#127909; 上传视频</button>
            <button type="button" class="btn btn-sm" onclick="clearShowcaseVideo()">清除</button>
            <input type="file" id="scVideoFile" accept="video/*" style="display:none;" onchange="handleShowcaseVideo(this)">
          </div>
          <div class="bulk-hint" style="line-height:1.6;">支持 MP4 / WEBM / MOV / M4V，单个 ≤30MB；视频保存在服务器，选手端 web / 小程序可直接播放（不做压缩，请控制时长与体积）。</div>
        </div>
      </div>
      <div class="form-group" id="scVideoStyleBox">
        <label class="form-label">视频播放样式 · 展示方式</label>
        <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;">
          <span style="font-size:12px;color:var(--color-text-dim);min-width:60px;">展示方式</span>
          <button type="button" class="sc-style-chip" data-mode="auto" onclick="setScVideoMode('auto')">&#9654; 进入即自动播放</button>
          <button type="button" class="sc-style-chip" data-mode="click" onclick="setScVideoMode('click')">&#128444; 封面点击播放</button>
        </div>
        <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-top:8px;">
          <span style="font-size:12px;color:var(--color-text-dim);min-width:60px;">播放选项</span>
          <button type="button" class="sc-style-chip" data-opt="loop" onclick="toggleScVideoOpt('loop')">&#128257; 循环播放</button>
          <button type="button" class="sc-style-chip" data-opt="muted" onclick="toggleScVideoOpt('muted')">&#128263; 静音</button>
        </div>
        <div class="bulk-hint" style="margin-top:6px;line-height:1.6;">「进入即自动播放」建议配合「静音」（浏览器 / 微信默认禁止有声自动播放）；「封面点击播放」先展示封面图，点击后再播放，并可全屏、随时退出。</div>
      </div>
      <div class="bulk-hint" style="line-height:1.6;">照片会压缩至 ≤400KB；名称、标签、口号、荣誉、视频将展示在选手端风采卡片上。</div>
    `,
    footer: `
      <button class="btn" onclick="closeModal()">取消</button>
      <button class="btn btn-primary" onclick="saveShowcaseItem()">保存选手</button>
    `,
  });
  _renderScVideoPreview();
  renderScVideoStyleChips();
}

// 视频播放样式 / 展示方式的选中态渲染与切换
function renderScVideoStyleChips() {
  const box = document.getElementById('scVideoStyleBox');
  if (!box) return;
  box.querySelectorAll('.sc-style-chip[data-mode]').forEach(el => {
    el.classList.toggle('on', el.getAttribute('data-mode') === _scVideoMode);
  });
  const loopEl = box.querySelector('.sc-style-chip[data-opt="loop"]');
  const mutedEl = box.querySelector('.sc-style-chip[data-opt="muted"]');
  if (loopEl) loopEl.classList.toggle('on', _scVideoLoop);
  if (mutedEl) mutedEl.classList.toggle('on', _scVideoMuted);
}
function setScVideoMode(m) { _scVideoMode = m === 'click' ? 'click' : 'auto'; renderScVideoStyleChips(); }
function toggleScVideoOpt(opt) {
  if (opt === 'loop') _scVideoLoop = !_scVideoLoop;
  if (opt === 'muted') _scVideoMuted = !_scVideoMuted;
  renderScVideoStyleChips();
}

function _renderScPhotoPreview() {
  const box = document.getElementById('scPhotoBox');
  if (!box) return;
  // 照片可为 dataURL（旧数据）或站内素材地址 /api/notice-file/...（新上传）或外链
  if (_scPhotoDraft && /^(data:image\/|\/api\/|https?:\/\/)/.test(_scPhotoDraft)) box.innerHTML = `<img src="${scMediaUrl(_scPhotoDraft)}" style="width:100%;height:100%;object-fit:cover;">`;
  else box.innerHTML = `<span style="font-size:44px;">${_scPhotoDraft ? escapeHtml(_scPhotoDraft) : '🖼'}</span>`;
}
function clearShowcasePhoto() { _scPhotoDraft = ''; _renderScPhotoPreview(); }

// ── 风采视频：上传到服务端素材目录（/api/admin/notice/upload kind=video），保存返回的站内地址 ──
function _renderScVideoPreview() {
  const box = document.getElementById('scVideoBox');
  if (!box) return;
  if (_scVideoDraft) {
    box.innerHTML = `<video class="sc-admin-video-el" src="${escapeAttr(scMediaUrl(_scVideoDraft))}" controls preload="metadata"></video>`;
  } else {
    box.innerHTML = '<div class="sc-admin-video-empty">暂无视频</div>';
  }
}
function clearShowcaseVideo() { _scVideoDraft = ''; _renderScVideoPreview(); }
function _readFileAsDataURL(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onerror = () => reject(new Error('读取文件失败'));
    r.onload = () => resolve(r.result);
    r.readAsDataURL(file);
  });
}
async function handleShowcaseVideo(input) {
  const file = input.files && input.files[0];
  if (!file) return;
  if (file.size > 30 * 1024 * 1024) { showToast('视频过大，请选择 ≤30MB 的文件', 'error'); input.value = ''; return; }
  showToast('正在上传视频…', 'info');
  try {
    const dataUrl = await _readFileAsDataURL(file);
    const res = await adminApi('/api/admin/notice/upload', {
      method: 'POST',
      body: JSON.stringify({ kind: 'video', dataUrl, name: file.name || 'video.mp4' }),
    });
    if (res && res.file && res.file.url) {
      _scVideoDraft = String(res.file.url).split('?')[0]; // 只持久化站内路径，不带 apikey
      _renderScVideoPreview();
      showToast('视频上传成功', 'success');
    } else {
      showToast('上传失败：服务端未返回文件地址', 'error');
    }
  } catch (e) {
    showToast('上传失败：' + (e.message || '请检查网络'), 'error');
  }
  input.value = '';
}
async function handleShowcasePhoto(input) {
  const file = input.files && input.files[0];
  if (!file) return;
  if (file.size > 6 * 1024 * 1024) { showToast('图片过大，请选择 ≤6MB 的图片', 'error'); input.value = ''; return; }
  showToast('正在上传照片…', 'info');
  try {
    const dataUrl = await _compressImageFile(file, 800, 390 * 1024);
    // 上传到服务端素材目录，保存站内地址（避免 base64 撑大小程序 setData / 拖慢首屏）
    const res = await adminApi('/api/admin/notice/upload', {
      method: 'POST', body: JSON.stringify({ kind: 'image', dataUrl, name: file.name || 'photo.jpg' }),
    });
    if (res && res.file && res.file.url) {
      _scPhotoDraft = String(res.file.url).split('?')[0]; // 只持久化站内路径
      _renderScPhotoPreview();
      showToast('照片上传成功', 'success');
    } else {
      showToast('照片上传失败：服务端未返回文件地址', 'error');
    }
  } catch (e) { showToast(e.message || '图片处理失败', 'error'); }
  input.value = '';
}

async function saveShowcaseItem() {
  const name = (document.getElementById('sc_name').value || '').trim();
  if (!name) return showToast('请填写选手名称', 'warning');
  const tags = (document.getElementById('sc_tags').value || '')
    .split(/[,，、\s]+/).map(t => t.trim()).filter(Boolean).slice(0, 8);
  const slogan = (document.getElementById('sc_slogan').value || '').trim();
  const achievements = (document.getElementById('sc_achievements').value || '')
    .split('\n').map(a => a.trim()).filter(Boolean).slice(0, 10);
  const item = {
    id: (_scEditIndex >= 0 && window._showcase.items[_scEditIndex] && window._showcase.items[_scEditIndex].id) || ('sc_' + Date.now().toString(36)),
    name, photo: _scPhotoDraft || '', video: _scVideoDraft || '', tags, slogan, achievements,
    videoMode: _scVideoMode, videoLoop: !!_scVideoLoop, videoMuted: !!_scVideoMuted,
    order: _scEditIndex >= 0 ? (window._showcase.items[_scEditIndex].order || 0) : window._showcase.items.length,
  };
  if (_scEditIndex >= 0) window._showcase.items[_scEditIndex] = item;
  else window._showcase.items.push(item);
  closeModal();
  renderShowcaseGrid();
  await persistShowcase('选手风采已保存');
}

async function removeShowcaseItem(index) {
  const it = window._showcase.items[index];
  if (!it) return;
  if (!confirm(`确定删除「${it.name || '该选手'}」的风采吗？`)) return;
  window._showcase.items.splice(index, 1);
  renderShowcaseGrid();
  await persistShowcase('已删除');
}

// ===== 防刷分机制 面板：开关 + 阈值（规则与服务端 antiFarmCheck 一一对应） =====
async function loadAntiFarmPanel() {
  const box = document.getElementById('afRules');
  try {
    const r = await adminApi('/api/admin/anti-farm');
    const c = r.config || {};
    const set = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
    const chk = document.getElementById('af_enabled'); if (chk) chk.checked = !!c.enabled;
    set('af_windowMinutes', c.windowMinutes);
    set('af_maxConcurrent', c.maxConcurrent);
    set('af_minDurationMinutes', c.minDurationMinutes);
    set('af_minPlayers', c.minPlayers);
    set('af_maxWinsPerDay', c.maxWinsPerDay);
    if (box) {
      box.innerHTML = (r.rules || []).map((x, i) => `<div>· <b>${escapeHtml(x.title)}</b>：${escapeHtml(x.desc)}</div>`).join('');
    }
  } catch (e) {
    if (box) box.innerHTML = `<span style="color:var(--color-danger,#e74c3c);">加载失败：${escapeHtml(e.message || '网络异常')}</span>`;
  }
}

async function saveAntiFarm() {
  const v = (id) => { const el = document.getElementById(id); return el ? el.value : ''; };
  const chk = document.getElementById('af_enabled');
  const body = {
    enabled: !!(chk && chk.checked),
    windowMinutes: parseInt(v('af_windowMinutes'), 10) || 0,
    maxConcurrent: parseInt(v('af_maxConcurrent'), 10) || 0,
    minDurationMinutes: parseInt(v('af_minDurationMinutes'), 10) || 0,
    minPlayers: parseInt(v('af_minPlayers'), 10) || 0,
    maxWinsPerDay: parseInt(v('af_maxWinsPerDay'), 10) || 0,
  };
  try {
    await adminApiWithSuperAuth('/api/admin/anti-farm', { method: 'POST', body: JSON.stringify(body) });
    showToast('防刷分设置已保存', 'success');
    loadAntiFarmPanel();
  } catch (e) { showToast(e.message || '保存失败'); }
}

// ===== 大额操作告警 面板（超管）：开关 + 阈值 =====
// 规则与服务端一致：仅「关闭 → 开启」免验证；已开启后再关闭或改阈值需超管二次身份验证。
async function loadLargeOpAlertPanel() {
  const el = document.getElementById('loaPanel');
  if (!el) return;
  if (!isSuperAdminMe()) { el.innerHTML = '<span style="color:var(--color-text-dim);">仅超级管理员可配置</span>'; return; }
  try {
    const res = await adminApi('/api/admin/large-op-alert-config');
    const c = (res && res.config) || {};
    el.innerHTML = `
      <label class="form-label" style="display:flex;align-items:center;gap:8px;margin-bottom:10px;">
        <input type="checkbox" id="loa_enabled" ${c.enabled ? 'checked' : ''}> 开启大额操作告警（关闭后不再发送任何告警）
      </label>
      <div class="form-row">
        <div class="form-group">
          <label class="form-label">充值告警阈值（¥，达到或超过即告警）</label>
          <input class="input" type="number" id="loa_recharge" min="1" value="${c.rechargeAmount || 1000}">
        </div>
        <div class="form-group">
          <label class="form-label">发放门票 / 月票 / 冠军卡阈值（张）</label>
          <input class="input" type="number" id="loa_ticket" min="1" value="${c.ticketCount || 10}">
        </div>
      </div>
      <div style="font-size:12px;color:var(--color-text-dim);line-height:1.6;">
        当前状态：${c.enabled ? '<b style="color:var(--color-green);">已开启</b>' : '<b style="color:var(--color-orange);">已关闭</b>'}；
        收件人为全部超级管理员已绑定的邮箱与手机号。
      </div>`;
  } catch (e) {
    el.innerHTML = `<span style="color:var(--color-red);">加载失败：${escapeHtml(e.message || e)}</span>`;
  }
}
async function saveLargeOpAlertConfig() {
  const g = (id) => document.getElementById(id);
  const enabled = !!(g('loa_enabled') || {}).checked;
  const rechargeAmount = Math.floor(Number((g('loa_recharge') || {}).value)) || 1000;
  const ticketCount = Math.floor(Number((g('loa_ticket') || {}).value)) || 10;
  try {
    const r = await adminApiWithSuperAuth('/api/admin/large-op-alert-config', {
      method: 'POST',
      body: JSON.stringify({ enabled, rechargeAmount, ticketCount }),
    }, '修改大额操作告警配置（已开启后关闭或改阈值）');
    if (!r) return; // 用户取消身份验证
    showToast('大额告警配置已保存（' + (r.config && r.config.enabled ? '已开启' : '已关闭') + '）', 'success');
    loadLargeOpAlertPanel();
  } catch (e) { showToast(e.message || '保存失败', 'error'); }
}

// ===== 充值 / 支付 面板（超管）：开关 + 渠道配置 + 订单管理 =====
async function loadRechargePanel() {
  const el = document.getElementById('rechargePanel');
  if (!el) return;
  try {
    const d = await adminApi('/api/admin/recharge-config');
    const c = d.config || {};
    const tpls = d.templates || [];
    const chField = (key, f, val) => {
      const id = 'rcg_' + key + '_' + f.key;
      const type = f.type === 'password' ? 'password' : 'text';
      const ph = f.secret && val ? '已保存（留空保持原值）' : (f.placeholder || '');
      return '<div style="margin-top:4px;"><label class="form-label" style="font-size:12px;">' + escapeHtml(f.label) + (f.required ? ' <b style="color:var(--color-red);">*</b>' : '') + '</label>'
        + '<input class="input" id="' + id + '" type="' + type + '" value="' + (f.secret ? '' : escapeAttr(val || '')) + '" placeholder="' + escapeAttr(ph) + '"' + (f.type === 'password' ? ' autocomplete="new-password"' : '') + '></div>';
    };
    const chBox = tpls.map(t => {
      const ch = (c.channels || {})[t.key] || {};
      const fields = ch.fields || {};
      return '<div style="border:1px solid var(--color-border);border-radius:8px;padding:10px 12px;margin-top:8px;">'
        + '<label style="display:flex;align-items:center;gap:6px;font-size:13px;cursor:pointer;">'
        + '<input type="checkbox" id="rcg_' + t.key + '_enabled"' + (ch.enabled ? ' checked' : '') + '>'
        + '<b>' + escapeHtml(t.label) + '</b>' + (t.sdk ? ' <span style="color:var(--color-orange);font-size:11px;">SDK 预留</span>' : '')
        + '</label>'
        + '<div class="sms-help">' + escapeHtml(t.desc || '') + '</div>'
        + (t.fields || []).map(f => chField(t.key, f, fields[f.key])).join('')
        + '</div>';
    }).join('');
    // 最近订单
    let ordersHtml = '';
    try {
      const od = await adminApi('/api/admin/recharge-orders');
      const orders = od.orders || [];
      if (orders.length) {
        ordersHtml = '<details style="margin-top:10px;"><summary style="cursor:pointer;font-size:12px;color:var(--color-text-dim);">📋 充值订单（最近 ' + orders.length + ' 条）</summary>'
          + '<div style="max-height:260px;overflow:auto;margin-top:6px;">' + orders.map(o =>
            '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:6px 0;border-bottom:1px dashed var(--color-border);font-size:12px;">'
            + '<code>' + escapeHtml(o.id) + '</code>'
            + '<span>' + escapeHtml(o.nickname || '') + ' #' + String(o.memberNo || '').padStart(7, '0') + '</span>'
            + '<b style="color:var(--color-gold);">¥' + o.amount + '</b>'
            + '<span>' + (o.channel === 'wechat' ? '微信' : '支付宝') + ' · ' + (o.mode === 'mock' ? '模拟' : (o.mode || '')) + '</span>'
            + '<span>' + fmtDateTime(o.createdAt) + '</span>'
            + (o.status === 'pending'
              ? '<button class="btn btn-sm" onclick="adminConfirmRecharge(\\\'' + o.id + '\\\')">✔ 确认到账</button>'
              : '<span style="color:' + (o.status === 'paid' ? 'var(--color-green)' : 'var(--color-text-dim)') + ';">' + (o.status === 'paid' ? '已到账' : (o.status === 'cancelled' ? '已取消' : o.status)) + '</span>')
            + '</div>').join('') + '</div></details>';
      } else {
        ordersHtml = '<div class="sms-help" style="margin-top:10px;">暂无充值订单。</div>';
      }
    } catch (e) { ordersHtml = ''; }
    el.innerHTML = ''
      + '<div class="field-row" style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px;">'
      + '<label style="display:flex;align-items:center;gap:6px;font-size:13px;cursor:pointer;">'
      + '<input type="checkbox" id="rcg_enabled"' + (c.enabled ? ' checked' : '') + '>'
      + '<b>开启充值功能</b><span class="sms-help" style="margin:0;">（开启后选手端「我的」页出现「余额充值」入口）</span>'
      + '</label></div>'
      + '<div style="display:flex;gap:10px;flex-wrap:wrap;margin-bottom:6px;">'
      + '<div><label class="form-label" style="font-size:12px;">单笔最低（¥）</label><input class="input" id="rcg_minAmount" type="number" min="1" value="' + (c.minAmount || 1) + '" style="width:110px;"></div>'
      + '<div><label class="form-label" style="font-size:12px;">单笔最高（¥）</label><input class="input" id="rcg_maxAmount" type="number" min="1" value="' + (c.maxAmount || 20000) + '" style="width:110px;"></div>'
      + '</div>'
      + chBox
      + '<div class="sms-actions" style="margin-top:10px;"><button class="btn btn-primary" onclick="saveRechargeConfig()">💾 保存充值配置</button>'
      + '<span class="sms-help" style="margin:0;">密钥仅保存在服务器；留空表示不修改。</span></div>'
      + ordersHtml;
  } catch (e) {
    el.innerHTML = '<span style="color:var(--color-red);">加载失败：' + escapeHtml(e.message || e) + '</span>';
  }
}
async function saveRechargeConfig() {
  const v = id => { const el = document.getElementById(id); return el ? el.value : ''; };
  const ck = id => { const el = document.getElementById(id); return !!(el && el.checked); };
  const channels = {};
  for (const key of ['wechat', 'alipay']) {
    const fields = {};
    document.querySelectorAll('[id^="rcg_' + key + '_"][id$="_x"], [id^="rcg_' + key + '_"]').forEach(inp => {
      const m = inp.id.match(new RegExp('^rcg_' + key + '_(.+)$'));
      if (m && m[1] !== 'enabled') fields[m[1]] = inp.value;
    });
    channels[key] = { enabled: ck('rcg_' + key + '_enabled'), fields };
  }
  try {
    const r = await adminApiWithSuperAuth('/api/admin/recharge-config', {
      method: 'POST',
      body: JSON.stringify({ enabled: ck('rcg_enabled'), minAmount: v('rcg_minAmount'), maxAmount: v('rcg_maxAmount'), channels }),
    }, '修改充值 / 支付配置（已开启后关闭或改参数）');
    if (!r) return; // 用户取消身份验证
    showToast('充值配置已保存（' + (r.config && r.config.enabled ? '已开启' : '已关闭') + '）', 'success');
    loadRechargePanel();
  } catch (e) { showToast(e.message || '保存失败', 'error'); }
}
async function adminConfirmRecharge(orderId) {
  if (!orderId) return;
  try {
    const r = await adminApi('/api/admin/recharge-confirm', { method: 'POST', body: JSON.stringify({ orderId }) });
    showToast('订单 ' + orderId + ' 已确认到账', 'success');
    loadRechargePanel();
  } catch (e) { showToast(e.message || '确认失败', 'error'); }
}

// API 密钥管理（系统设置内）=======
// 密钥已加密存储于服务器；「查看」与「生成/轮换」均需先通过超级管理员身份验证
async function refreshApiKey() {
  const box = document.getElementById('apiKeyViewer');
  if (!box) return;
  let superTicket;
  try {
    superTicket = (await requireSuperAuth('查看 API 密钥')).superTicket;
  } catch (e) { return; }
  if (!box) return;
  try {
    const data = await adminApi('/api/admin/api-key', { headers: { 'x-super-ticket': superTicket } });
    const k = data.apiKey || '';
    box.dataset.key = k;
    box.textContent = k ? ('当前密钥： ' + k) : '（未启用）';
  } catch (e) {
    if (box) box.textContent = '读取失败： ' + e.message;
  }
}
async function generateApiKey() {
  let superTicket;
  try {
    superTicket = (await requireSuperAuth('生成 / 轮换 API 密钥')).superTicket;
  } catch (e) { return; }
  try {
    const data = await adminApi('/api/admin/api-key', { method: 'POST', body: JSON.stringify({}), headers: { 'x-super-ticket': superTicket } });
    const k = data.apiKey || '';
    if (k && typeof window !== 'undefined') window.__POKER_API_KEY__ = k; // 立即生效：后续请求自动带新 key
    const box = document.getElementById('apiKeyViewer');
    if (box) { box.dataset.key = k; box.textContent = '已生成新密钥（网页端已自动同步，请复制配置到小程序）： ' + k; }
    showToast('新密钥已生成并保存（请立即复制，明文仅显示一次）', 'success');
  } catch (e) {
    showToast('生成失败： ' + e.message, 'error');
  }
}
function copyApiKey() {
  const box = document.getElementById('apiKeyViewer');
  const k = box && box.dataset && box.dataset.key;
  if (!k) { showToast('没有可复制的密钥', 'warning'); return; }
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(k).then(() => showToast('已复制', 'success'), () => showToast('复制失败，请手动选择', 'error'));
  } else {
    showToast('当前环境不支持自动复制，请手动选择', 'warning');
  }
}

// 赛季管理（系统设置内）=======
// 服务器为权威来源（/api/admin/seasons）；保存后同步写入本机设置，供本地会员结算打标使用。
let _seasonCache = { seasons: [], defaultSeasonId: '' };

// ── 自定义积分类型面板（设置页）──────────────────────────────────
// 独立榜单的「默认赛季」缓存（积分类型面板内可直接改，与「榜单排名」页同源）
let _stBoardSeasons = {};
let _stSeasons = [];
let _stDefaultSeasonId = '';

async function loadScoreTypesPanel() {
  const panel = document.getElementById('scoreTypesPanel');
  if (!panel) return;
  try {
    const data = await adminApi('/api/admin/score-types');
    _scoreTypesCache = data.scoreTypes || [];
    // 顺带取赛季与各榜单默认赛季：让「新建独立榜单 → 立刻设它自己的赛季」在一个面板内完成
    try {
      const bd = await adminApi('/api/admin/board-seasons');
      _stBoardSeasons = bd.boardSeasons || {};
      _stSeasons = bd.seasons || [];
      _stDefaultSeasonId = bd.defaultSeasonId || '';
    } catch (e2) { /* 赛季信息拿不到不影响类型列表 */ }
    renderScoreTypesPanel();
  } catch (e) {
    panel.innerHTML = `<span style="color:var(--color-red);">加载失败：${escapeHtml(e.message || '网络异常')}</span>`;
  }
}
function _stSeasonLabel(sid) {
  if (!sid) return '跟随全局默认';
  if (sid === '__all__') return '终身累计';
  const s = (_stSeasons || []).find(x => x.id === sid);
  return s ? s.name : sid;
}
// 删除自定义积分类型（独立榜单）：二段确认（有历史记录时再确认一次）
function deleteScoreType(id) {
  const t = (_scoreTypesCache || []).find(x => x.id === id) || {};
  const doDelete = async (force) => {
    try {
      await adminApi('/api/admin/score-types', { method: 'POST', body: JSON.stringify({ id, remove: true, force: !!force }) });
      showToast(`已删除「${t.name || id}」`, 'success');
      _scoreTypesCache = null;
      await loadScoreTypesPanel();
      try { refreshAdminRankings(); } catch (e) { /* 榜单页未打开 */ }
    } catch (e) {
      if (e && (e.status === 409 || /历史战绩/.test(e.message || ''))) {
        showConfirmModal('仍有历史记录', `${escapeHtml(e.message || '')}<br><br>确认要<b>彻底删除</b>「${escapeHtml(t.name || id)}」吗？`, () => doDelete(true));
        return;
      }
      showToast(e.message || '删除失败', 'error');
    }
  };
  showConfirmModal('删除积分类型',
    `确定删除「<b>${escapeHtml(t.name || id)}</b>」？<br>删除后它不再出现在榜单与「我的」页；<b>历史战绩中的分数会保留，但不再计入任何榜单</b>。此操作不可撤销。`,
    () => doDelete(false));
}

function renderScoreTypesPanel() {  const panel = document.getElementById('scoreTypesPanel');
  if (!panel) return;
  const types = _scoreTypesCache || [];
  if (!types.length) {
    panel.innerHTML = '<div class="bulk-hint" style="margin:0;">还没有自定义积分类型。可在上方「新建积分类型」，或直接在建赛的奖励明细里点「添加积分列（独立榜单）」。</div>';
    return;
  }
  panel.innerHTML = types.map(t => {
    const cur = _stBoardSeasons[t.id] || '';
    let opts = `<option value=""${cur ? '' : ' selected'}>跟随全局默认（${escapeHtml(_stSeasonLabel(_stDefaultSeasonId || ''))}）</option>`;
    opts += `<option value="__all__"${cur === '__all__' ? ' selected' : ''}>终身累计</option>`;
    (_stSeasons || []).slice().sort((a, b) => new Date(b.startAt) - new Date(a.startAt)).forEach(s => {
      opts += `<option value="${escapeAttr(s.id)}"${cur === s.id ? ' selected' : ''}>${escapeHtml(s.name)}</option>`;
    });
    return `
    <div class="score-type-row">
      <span class="st-ico">${escapeHtml(t.icon || '⭐')}</span>
      <span class="st-name">${escapeHtml(t.name)}</span>
      ${t.mergedIntoMaster
        ? '<span class="th-badge st-off">已并入大师赛榜</span>'
        : (t.archived ? '<span class="th-badge st-off">已停用</span>' : '<span class="th-badge">独立榜单</span>')}
      <span class="grow"></span>
      <span class="st-sea-k">我的页</span>
      <button class="btn btn-sm ${t.showInMine === false ? '' : 'btn-primary'}" style="min-width:64px;" onclick="toggleScoreTypeMine('${escapeAttr(t.id)}')">${t.showInMine === false ? '隐藏' : '展示'}</button>
      <span class="st-sea-k">默认赛季</span>
      <select class="input st-sea" onchange="setScoreTypeSeason('${escapeAttr(t.id)}', this.value)">${opts}</select>
      <button class="btn btn-sm" onclick="renameScoreType('${escapeAttr(t.id)}')">改名</button>
      <button class="btn btn-sm ${t.archived ? '' : 'btn-danger'}" onclick="toggleScoreType('${escapeAttr(t.id)}')">${t.archived ? '启用' : '停用'}</button>
      <button class="btn btn-sm btn-danger" onclick="deleteScoreType('${escapeAttr(t.id)}')" title="彻底删除该积分类型（历史分数保留但不再计入榜单）">删除</button>
    </div>`;
  }).join('');
}
// 独立榜单是否在选手端「我的」页展示（排名页恒展示）
async function toggleScoreTypeMine(id) {
  const t = (_scoreTypesCache || []).find(x => x.id === id);
  if (!t) return;
  try {
    await adminApi('/api/admin/score-types', { method: 'POST', body: JSON.stringify({ id, name: t.name, showInMine: t.showInMine === false }) });
    showToast(t.showInMine === false ? '「' + t.name + '」将在选手端「我的」页展示' : '「' + t.name + '」已从选手端「我的」页隐藏（排名页仍可查看）', 'success');
    await loadScoreTypesPanel();
  } catch (e) { showToast('操作失败：' + (e.message || '网络异常'), 'error'); }
}

// 给单个独立榜单设置默认赛季（选手端切到该榜时会自动落到这个赛季）
async function setScoreTypeSeason(boardId, seasonId) {
  try {
    await adminApi('/api/admin/board-seasons', { method: 'POST', body: JSON.stringify({ board: boardId, seasonId }) });
    if (seasonId) _stBoardSeasons[boardId] = seasonId; else delete _stBoardSeasons[boardId];
    const t = (_scoreTypesCache || []).find(x => x.id === boardId) || {};
    showToast(`「${t.name || boardId}」默认赛季已设为「${_stSeasonLabel(seasonId)}」`, 'success');
  } catch (e) { showToast(e.message || '设置失败', 'error'); }
}
async function promptAddScoreType() {
  const name = (window.prompt('新积分类型名称（如「大师积分」）：') || '').trim();
  if (!name) return;
  try {
    await adminApi('/api/admin/score-types', { method: 'POST', body: JSON.stringify({ name }) });
    showToast('已新建积分类型「' + name + '」', 'success');
    await loadScoreTypesPanel();
  } catch (e) { showToast('新建失败：' + (e.message || '网络异常'), 'error'); }
}
async function renameScoreType(id) {
  const t = (_scoreTypesCache || []).find(x => x.id === id);
  if (!t) return;
  const name = (window.prompt('修改积分类型名称：', t.name) || '').trim();
  if (!name || name === t.name) return;
  try {
    await adminApi('/api/admin/score-types', { method: 'POST', body: JSON.stringify({ id, name }) });
    showToast('已改名为「' + name + '」（榜单名称同步更新，历史数据保留）', 'success');
    await loadScoreTypesPanel();
  } catch (e) { showToast('改名失败：' + (e.message || '网络异常'), 'error'); }
}
async function toggleScoreType(id) {
  const t = (_scoreTypesCache || []).find(x => x.id === id);
  if (!t) return;
  try {
    await adminApi('/api/admin/score-types', { method: 'POST', body: JSON.stringify({ id, name: t.name, archived: !t.archived }) });
    showToast(t.archived ? '已启用（选手端恢复该榜单入口）' : '已停用（选手端不再显示该榜单，历史数据保留）', 'success');
    await loadScoreTypesPanel();
  } catch (e) { showToast('操作失败：' + (e.message || '网络异常'), 'error'); }
}

async function loadSeasonPanel() {  const panel = document.getElementById('seasonPanel');
  if (!panel) return;
  try {
    const data = await adminApi('/api/admin/seasons');
    _seasonCache = { seasons: data.seasons || [], defaultSeasonId: data.defaultSeasonId || '' };
    // 同步到本机设置（结算打标依据）+ 回填本地会员存量战绩
    const s = Store.getSettings();
    Store.saveSettings({ ...s, seasons: _seasonCache.seasons, defaultSeasonId: _seasonCache.defaultSeasonId });
    Store.migrateLocalSeasonIds();
    renderSeasonPanel();
  } catch (e) {
    panel.innerHTML = `<span style="color:var(--color-red);">加载失败：${escapeHtml(e.message || '网络异常')}（请确认服务器已连接）</span>`;
  }
}

function renderSeasonPanel() {
  const panel = document.getElementById('seasonPanel');
  if (!panel) return;
  const { seasons, defaultSeasonId } = _seasonCache;
  if (!seasons.length) {
    panel.innerHTML = '<span>尚未创建任何赛季。当前所有比赛积分计入「未归类」；创建赛季后会自动按比赛结束时间回填归属。</span>';
    return;
  }
  const now = Date.now();
  const statusOf = (s) => {
    if (s.archived) return { text: '已归档', color: 'var(--color-text-dim)' };
    const a = new Date(s.startAt).getTime(), b = new Date(s.endAt).getTime();
    if (now < a) return { text: '未开始', color: 'var(--color-text-dim)' };
    if (now > b) return { text: '已结束', color: 'var(--color-text-dim)' };
    return { text: '● 进行中', color: 'var(--color-green)' };
  };
  const rowHtml = (s) => {
    const st = statusOf(s);
    return `<tr>
      <td><strong>${escapeHtml(s.name)}</strong><div style="font-size:11px;color:var(--color-text-dim);">id: ${escapeHtml(s.id)}</div></td>
      <td style="white-space:nowrap;">${escapeHtml(formatSeasonDate(s.startAt))}</td>
      <td style="white-space:nowrap;">${escapeHtml(formatSeasonDate(s.endAt))}</td>
      <td style="color:${st.color};white-space:nowrap;">${st.text}</td>
      <td>${defaultSeasonId === s.id ? '<span class="badge gold">默认</span>' : `<button class="btn btn-sm" onclick="setDefaultSeason('${s.id}')">设为默认</button>`}</td>
      <td style="max-width:220px;color:var(--color-text-dim);font-size:12px;">${escapeHtml(s.note || '')}</td>
      <td style="white-space:nowrap;">
        <button class="btn btn-sm" onclick="openSeasonModal('${s.id}')">编辑</button>
        <button class="btn btn-sm" onclick="archiveSeason('${s.id}')">${s.archived ? '取消归档' : '归档'}</button>
        <button class="btn btn-sm btn-danger" onclick="deleteSeason('${s.id}')">删除</button>
      </td>
    </tr>`;
  };

  // 按「年度」分组：以赛季开始时间（缺失时用结束时间）的年份为准，无有效日期归入「未标注」。
  // 本年度默认展开；非本年度默认收起（赛季积累多了列表不至于拉得很长），点年份标题可展开/收起。
  const curYear = String(new Date().getFullYear());
  const groups = new Map();
  seasons.forEach(s => {
    const d = new Date(s.startAt || s.endAt);
    const label = isNaN(d.getTime()) ? '未标注' : String(d.getFullYear());
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(s);
  });
  const labels = [...groups.keys()].sort((a, b) => {
    if (a === '未标注') return 1;
    if (b === '未标注') return -1;
    return Number(b) - Number(a); // 新年份在前
  });
  const yState = seasonYearState();
  const head = '<thead><tr><th>赛季名称</th><th>开始</th><th>结束</th><th>状态</th><th>默认</th><th>备注</th><th>操作</th></tr></thead><tbody>';
  let html = '';
  labels.forEach(label => {
    const list = groups.get(label);
    const key = (label === '未标注') ? 'y_na' : ('y' + label);
    const isCur = (label === curYear);
    // 默认：本年度展开、其余收起；用户显式选择过则以其为准（跨刷新保持）
    const collapsed = Object.prototype.hasOwnProperty.call(yState, key) ? !!yState[key] : !isCur;
    html += `<div class="season-year-group" style="margin-bottom:10px;">
      <div class="dash-group-header" onclick="toggleSeasonYearGroup('${key}')" title="点击展开 / 收起该年度">
        <span class="dash-group-arrow" id="seasonYearArrow_${key}">${collapsed ? '▸' : '▾'}</span>
        <span class="dash-group-date">${escapeHtml(label)}${label === '未标注' ? '' : ' 年'}</span>
        ${isCur ? '<span class="badge gold">本年度</span>' : ''}
        <span style="color:var(--color-text-dim);font-size:12px;">${list.length} 个赛季</span>
        ${collapsed ? '<span style="color:var(--color-text-dim);font-size:12px;">（已收起，点击展开）</span>' : ''}
      </div>
      <div class="dash-group-body" id="seasonYearBody_${key}" style="${collapsed ? 'display:none;' : ''}">
        <div class="table-scroll"><table class="data-table">${head}${list.map(rowHtml).join('')}</tbody></table></div>
      </div>
    </div>`;
  });
  panel.innerHTML = html;
}

// —— 赛季列表的「年度分组」展开/收起状态（跨刷新保持；默认本年度展开、非本年度收起） ——
const SEASON_YEAR_KEY = 'poker_season_year_open';
let __seasonYearState = null;
function seasonYearState() {
  if (__seasonYearState) return __seasonYearState;
  try { __seasonYearState = JSON.parse(localStorage.getItem(SEASON_YEAR_KEY) || '{}') || {}; }
  catch (e) { __seasonYearState = {}; }
  return __seasonYearState;
}
function toggleSeasonYearGroup(key) {
  const body = document.getElementById('seasonYearBody_' + key);
  if (!body) return;
  const collapsed = body.style.display === 'none';
  const st = seasonYearState();
  st[key] = !collapsed; // true = 收起
  try { localStorage.setItem(SEASON_YEAR_KEY, JSON.stringify(st)); } catch (e) { /* 隐私模式等写入失败时忽略 */ }
  body.style.display = collapsed ? '' : 'none';
  const arrow = document.getElementById('seasonYearArrow_' + key);
  if (arrow) arrow.textContent = collapsed ? '▾' : '▸';
}

// 日期展示（YYYY-MM-DD）
function formatSeasonDate(v) {
  if (!v) return '';
  const d = new Date(v);
  if (isNaN(d.getTime())) return String(v);
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// ISO 时间 → <input type=date> 的本地日期值
function toDateInputValue(v) {
  if (!v) return '';
  const d = new Date(v);
  if (isNaN(d.getTime())) return '';
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function openSeasonModal(id) {
  const editing = id ? (_seasonCache.seasons.find(s => s.id === id) || null) : null;
  const s = editing || { name: '', startAt: '', endAt: '', note: '', archived: false };
  showModal({
    title: editing ? '编辑赛季' : '新建赛季',
    body: `
      <div class="form-group">
        <label class="form-label">赛季名称 *</label>
        <input class="input" id="season_name" value="${escapeAttr(s.name)}" placeholder="如：2026 春季赛">
      </div>
      <div class="form-row">
        <div class="form-group">
          <label class="form-label">开始日期 *</label>
          <input class="input" type="date" id="season_start" value="${escapeAttr(toDateInputValue(s.startAt))}">
        </div>
        <div class="form-group">
          <label class="form-label">结束日期 *</label>
          <input class="input" type="date" id="season_end" value="${escapeAttr(toDateInputValue(s.endAt))}">
        </div>
      </div>
      <div class="bulk-hint" style="margin:-6px 0 10px;">按比赛<b>结束时间</b>归属赛季；开始 / 结束当天均计入（含首尾）。</div>
      <div class="form-group">
        <label class="form-label">备注</label>
        <input class="input" id="season_note" value="${escapeAttr(s.note || '')}" placeholder="可选，如：积分赛季 · 每赛季 Top10 有奖">
      </div>
      <label class="form-label" style="display:flex;align-items:center;gap:8px;">
        <input type="checkbox" id="season_archived" ${s.archived ? 'checked' : ''}> 归档（不再作为当前赛季，但榜单仍可查询）
      </label>
    `,
    footer: `
      <button class="btn" onclick="closeModal()">取消</button>
      <button class="btn btn-primary" onclick="saveSeasonModal('${editing ? escapeAttr(editing.id) : ''}')">保存</button>
    `,
  });
}

async function saveSeasonModal(id) {
  const name = (document.getElementById('season_name').value || '').trim();
  const startD = document.getElementById('season_start').value;
  const endD = document.getElementById('season_end').value;
  const note = (document.getElementById('season_note').value || '').trim();
  const archived = !!document.getElementById('season_archived').checked;
  if (!name) return showToast('请填写赛季名称', 'warning');
  if (!startD || !endD) return showToast('请选择起止日期', 'warning');
  // 本地时区：开始当天 00:00:00 / 结束当天 23:59:59（含首尾）
  const startAt = new Date(startD + 'T00:00:00').toISOString();
  const endAt = new Date(endD + 'T23:59:59').toISOString();
  if (new Date(endAt).getTime() <= new Date(startAt).getTime()) return showToast('结束日期不得早于开始日期', 'warning');
  const seasons = _seasonCache.seasons.slice();
  if (id) {
    const i = seasons.findIndex(s => s.id === id);
    if (i >= 0) seasons[i] = { ...seasons[i], name, startAt, endAt, note, archived };
  } else {
    seasons.push({ id: 'S' + Date.now().toString(36), name, startAt, endAt, note, archived, createdAt: new Date().toISOString() });
  }
  const ok = await commitSeasons(seasons, _seasonCache.defaultSeasonId);
  if (ok) closeModal();
}

async function commitSeasons(seasons, defaultSeasonId) {
  try {
    const data = await adminApi('/api/admin/seasons', {
      method: 'POST',
      body: JSON.stringify({ seasons, defaultSeasonId: defaultSeasonId || '' }),
    });
    _seasonCache = { seasons: data.seasons || [], defaultSeasonId: data.defaultSeasonId || '' };
    const s = Store.getSettings();
    Store.saveSettings({ ...s, seasons: _seasonCache.seasons, defaultSeasonId: _seasonCache.defaultSeasonId });
    Store.migrateLocalSeasonIds();
    renderSeasonPanel();
    showToast('赛季配置已保存', 'success');
    return true;
  } catch (e) {
    showToast('保存失败：' + (e.message || '网络异常'), 'error');
    return false;
  }
}

function setDefaultSeason(id) {
  const def = _seasonCache.defaultSeasonId === id ? '' : id;
  commitSeasons(_seasonCache.seasons.slice(), def);
}

function archiveSeason(id) {
  const seasons = _seasonCache.seasons.map(s => s.id === id ? { ...s, archived: !s.archived } : s);
  commitSeasons(seasons, _seasonCache.defaultSeasonId);
}

function deleteSeason(id) {
  const s = _seasonCache.seasons.find(x => x.id === id);
  showConfirmModal('删除赛季',
    `确定删除赛季「${escapeHtml(s ? s.name : id)}」吗？<br>已归属该赛季的历史积分不会丢失，会按比赛结束时间重新归集到其它赛季或「未归类」。`,
    () => {
      const seasons = _seasonCache.seasons.filter(x => x.id !== id);
      const def = _seasonCache.defaultSeasonId === id ? '' : _seasonCache.defaultSeasonId;
      commitSeasons(seasons, def);
    });
}

// 通知（公告）系统设置内 =======
async function loadNoticePanel() {
  const meta = document.getElementById('noticeMeta');
  try {
    const data = await adminApi('/api/admin/notice');
    const n = data.notice || {};
    const en = document.getElementById('notice_enabled');
    const ti = document.getElementById('notice_title');
    const co = document.getElementById('notice_content');
    if (en) en.checked = !!n.enabled;
    if (ti) ti.value = n.title || '';
    if (co) co.value = n.content || '';
    _noticeImages = Array.isArray(n.images) ? n.images.slice() : [];
    _noticeAttachments = Array.isArray(n.attachments) ? n.attachments.slice() : [];
    renderNoticeAssets();
    if (meta) {
      const extra = [];
      if (_noticeImages.length) extra.push(_noticeImages.length + ' 图');
      if (_noticeAttachments.length) extra.push(_noticeAttachments.length + ' 附件');
      meta.textContent = (n.enabled ? '● 已开启 · ' : '○ 已关闭 · ')
        + (extra.length ? extra.join(' + ') + ' · ' : '')
        + (n.updatedAt ? ('上次更新 ' + new Date(n.updatedAt).toLocaleString('zh-CN')) : '未设置');
    }
  } catch (e) {
    if (meta) meta.textContent = '读取失败：' + (e.message || '网络异常');
  }
}

// ─── 通知（公告）：emoji / 图片 / 附件 ───
let _noticeImages = [];        // [{ id, name, size, mime }]
let _noticeAttachments = [];
const NOTICE_EMOJIS = ['😀', '😄', '😉', '😎', '🤝', '👍', '👏', '🙏', '🎉', '🎊', '🔥', '⭐', '❤️', '💎', '🏆', '🥇', '🎯', '🎁', '🎫', '🃏', '🀄', '💰', '⏰', '📢', '📣', '📌', '✅', '❗', '⚠️', '🚀', '🍀', '🌟', '💡', '📅', '🎤', '🎬', '🍻', '🤩', '😮', '🫡'];

function renderNoticeEmojiBar() {
  const bar = document.getElementById('noticeEmojiBar');
  if (!bar || bar.dataset.ready) return;
  bar.dataset.ready = '1';
  bar.innerHTML = NOTICE_EMOJIS.map(e =>
    `<button type="button" class="btn btn-sm" style="padding:2px 6px;font-size:15px;line-height:1.2;" onclick="insertNoticeEmoji('${e}')">${e}</button>`
  ).join('') + `<span style="font-size:12px;color:var(--color-text-dim);align-self:center;margin-left:4px;">点上方表情插入到正文光标处</span>`;
}

function insertNoticeEmoji(ch) {
  const ta = document.getElementById('notice_content');
  if (!ta) return;
  const s = ta.selectionStart == null ? ta.value.length : ta.selectionStart;
  const e = ta.selectionEnd == null ? ta.value.length : ta.selectionEnd;
  ta.value = ta.value.slice(0, s) + ch + ta.value.slice(e);
  ta.focus();
  const pos = s + ch.length;
  try { ta.setSelectionRange(pos, pos); } catch (err) { /* 忽略 */ }
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result || ''));
    fr.onerror = () => reject(new Error('读取文件失败'));
    fr.readAsDataURL(file);
  });
}

async function uploadNoticeAsset(kind, file) {
  if (!file) return;
  if (kind === 'image' && !/^image\//.test(file.type || '')) return showToast('请选择图片文件', 'warning');
  if (file.size > 10 * 1024 * 1024) return showToast('单个文件不得超过 10MB', 'warning');
  const list = kind === 'image' ? _noticeImages : _noticeAttachments;
  if (list.length >= 9) return showToast(kind === 'image' ? '图片最多 9 张' : '附件最多 9 个', 'warning');
  showToast('上传中…', 'info');
  try {
    const dataUrl = await readFileAsDataUrl(file);
    const r = await adminApi('/api/admin/notice/upload', {
      method: 'POST',
      body: JSON.stringify({ kind, name: file.name || (kind === 'image' ? 'image.png' : 'file'), dataUrl }),
    });
    const f = r.file || {};
    list.push({ id: f.id, name: f.name || file.name || '', size: f.size || file.size || 0, mime: f.mime || file.type || '' });
    renderNoticeAssets();
    showToast(kind === 'image' ? '图片已添加（保存后生效）' : '附件已添加（保存后生效）', 'success');
  } catch (e) {
    showToast('上传失败：' + (e.message || '网络异常'), 'error');
  }
}

function uploadNoticeImage(input) {
  const f = input && input.files && input.files[0];
  if (input) input.value = '';
  uploadNoticeAsset('image', f);
}

function uploadNoticeFile(input) {
  const f = input && input.files && input.files[0];
  if (input) input.value = '';
  uploadNoticeAsset('file', f);
}

// 粘贴：剪贴板里有图片则自动上传为通知配图（文本粘贴不受影响）
function onNoticePaste(ev) {
  const items = (ev && ev.clipboardData && ev.clipboardData.items) || [];
  for (const it of items) {
    if (it.type && it.type.indexOf('image/') === 0) {
      const file = it.getAsFile();
      if (file) {
        ev.preventDefault();
        uploadNoticeAsset('image', file);
        return;
      }
    }
  }
}

function removeNoticeAsset(kind, id) {
  if (kind === 'image') _noticeImages = _noticeImages.filter(x => x.id !== id);
  else _noticeAttachments = _noticeAttachments.filter(x => x.id !== id);
  renderNoticeAssets();
}

function fmtFileSize(n) {
  const b = Number(n) || 0;
  if (b < 1024) return b + ' B';
  if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' KB';
  return (b / 1024 / 1024).toFixed(2) + ' MB';
}

function renderNoticeAssets() {
  renderNoticeEmojiBar();
  const box = document.getElementById('noticeAssets');
  if (!box) return;
  let html = '';
  if (_noticeImages.length) {
    html += `<div style="font-size:12px;color:var(--color-text-dim);margin-bottom:6px;">配图（${_noticeImages.length}/9）</div>
      <div style="display:flex;flex-wrap:wrap;gap:8px;">` +
      _noticeImages.map((im, i) => `
        <div style="position:relative;width:86px;">
          <img src="/api/notice-file/${escapeAttr(im.id)}?apikey=${encodeURIComponent(window.__POKER_API_KEY__ || '')}" alt="${escapeAttr(im.name || '')}"
               style="width:86px;height:86px;object-fit:cover;border-radius:8px;border:1px solid var(--color-border);background:var(--color-bg-2);">
          <button class="btn btn-sm btn-danger" style="position:absolute;top:-6px;right:-6px;padding:0 6px;font-size:12px;line-height:18px;height:18px;" onclick="removeNoticeAsset('image','${escapeAttr(im.id)}')" title="移除">×</button>
          <div style="font-size:10px;color:var(--color-text-dim);margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(im.name || ('图 ' + (i + 1)))}</div>
        </div>`).join('') + `</div>`;
  }
  if (_noticeAttachments.length) {
    html += `<div style="font-size:12px;color:var(--color-text-dim);margin:10px 0 6px;">附件（${_noticeAttachments.length}/9）</div>` +
      _noticeAttachments.map(a => `
        <div style="display:flex;align-items:center;gap:8px;padding:6px 8px;border:1px solid var(--color-border);border-radius:8px;margin-bottom:6px;font-size:13px;">
          <span>${/\.pdf$/i.test(a.name || '') ? '📕' : /\.(docx?|wps)$/i.test(a.name || '') ? '📘' : /\.(xlsx?|csv)$/i.test(a.name || '') ? '📗' : '📎'}</span>
          <span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(a.name || '附件')}</span>
          <span style="color:var(--color-text-dim);font-size:12px;white-space:nowrap;">${fmtFileSize(a.size)}</span>
          <button class="btn btn-sm" onclick="window.open('/api/notice-file/${escapeAttr(a.id)}?apikey=${encodeURIComponent(window.__POKER_API_KEY__ || '')}','_blank')">查看</button>
          <button class="btn btn-sm btn-danger" onclick="removeNoticeAsset('file','${escapeAttr(a.id)}')">移除</button>
        </div>`).join('');
  }
  if (!_noticeImages.length && !_noticeAttachments.length) html = '';
  box.innerHTML = html;
}

// 预览：按小程序弹窗样式渲染（正文保留换行、图片可点开、附件列出）
function previewNotice() {
  const title = (document.getElementById('notice_title').value || '').trim() || '通知';
  const content = document.getElementById('notice_content').value || '';
  const imgHtml = _noticeImages.length
    ? `<div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:10px;">` +
      _noticeImages.map(im => `<img src="/api/notice-file/${escapeAttr(im.id)}?apikey=${encodeURIComponent(window.__POKER_API_KEY__ || '')}" style="width:96px;height:96px;object-fit:cover;border-radius:8px;border:1px solid var(--color-border);">`).join('') + `</div>`
    : '';
  const fileHtml = _noticeAttachments.length
    ? `<div style="margin-top:10px;">` + _noticeAttachments.map(a => `
        <div style="display:flex;align-items:center;gap:8px;padding:8px 10px;border:1px solid var(--color-border);border-radius:8px;margin-top:6px;font-size:13px;">
          <span>📎</span><span style="flex:1;">${escapeHtml(a.name || '附件')}</span>
          <span style="color:var(--color-text-dim);font-size:12px;">${fmtFileSize(a.size)}</span>
          <span style="color:var(--color-gold);font-size:12px;">点击预览</span>
        </div>`).join('') + `</div>`
    : '';
  showModal({
    title: '弹窗效果预览（小程序）',
    body: `<div style="max-width:340px;margin:0 auto;border-radius:14px;border:1px solid var(--color-border);background:var(--color-card);padding:16px;">
        <div style="font-size:15px;font-weight:700;text-align:center;margin-bottom:10px;">${escapeHtml(title)}</div>
        <div style="font-size:14px;line-height:1.7;white-space:pre-wrap;word-break:break-word;">${escapeHtml(content)}</div>
        ${imgHtml}${fileHtml}
      </div>`,
    footer: '<button class="btn" onclick="closeModal()">关闭预览</button>',
  });
}

async function saveNotice() {
  const enabled = !!document.getElementById('notice_enabled').checked;
  const title = (document.getElementById('notice_title').value || '').trim();
  const content = (document.getElementById('notice_content').value || '');
  if (enabled && !content.trim() && !_noticeImages.length && !_noticeAttachments.length) {
    return showToast('开启通知时，请填写文字内容，或至少添加一张图片 / 一个附件', 'warning');
  }
  try {
    await adminApi('/api/admin/notice', {
      method: 'POST',
      body: JSON.stringify({ notice: { enabled, title, content, images: _noticeImages, attachments: _noticeAttachments } }),
    });
    const extra = [];
    if (_noticeImages.length) extra.push(_noticeImages.length + ' 张图');
    if (_noticeAttachments.length) extra.push(_noticeAttachments.length + ' 个附件');
    showToast((enabled ? '通知已开启并保存' : '通知已关闭并保存') + (extra.length ? '（含 ' + extra.join('、') + '）' : ''), 'success');
    loadNoticePanel();
  } catch (e) {
    showToast('保存失败：' + (e.message || '网络异常'), 'error');
  }
}

// 批量邮件（勾选注册用户群发）=======
async function showBulkEmailModal() {
  // 拉最新用户列表（含邮箱）；失败则退回缓存
  let users = [];
  try {
    users = await fetchServerUsers();
    window.__serverUsers = users;
  } catch (e) {
    users = window.__serverUsers || [];
  }
  const active = users.filter(u => !u.disabled);
  const withEmail = active.filter(u => String(u.email || '').trim());
  const noEmail = active.length - withEmail.length;
  const rows = withEmail.map(u => `
    <label style="display:flex;align-items:center;gap:8px;padding:6px 8px;border-bottom:1px solid var(--color-border);font-size:13px;cursor:pointer;">
      <input type="checkbox" class="bulk-mail-ck" value="${escapeAttr(u.id)}" checked onchange="updateBulkEmailCount()">
      <span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">
        <b>${escapeHtml(u.nickname || '')}</b>
        <span style="color:var(--color-text-dim);">#${String(u.memberNo || 0).padStart(7, '0')} · ${escapeHtml(u.email)}</span>
      </span>
    </label>`).join('');
  showModal({
    title: '批量发送邮件',
    body: `
      <div class="bulk-hint" style="margin-bottom:8px;">共 <b>${withEmail.length}</b> 位注册用户已绑定邮箱${noEmail ? `（另有 ${noEmail} 位未绑定，无法接收）` : ''}。</div>
      <div class="form-row">
        <div class="form-group">
          <label class="form-label">搜索（昵称 / 编号 / 邮箱）</label>
          <input class="input" id="bulkMailSearch" placeholder="输入关键词过滤下方名单" oninput="filterBulkEmailList()">
        </div>
      </div>
      <div style="display:flex;gap:8px;align-items:center;margin:6px 0;">
        <button class="btn btn-sm" onclick="bulkEmailToggleAll(true)">全选</button>
        <button class="btn btn-sm" onclick="bulkEmailToggleAll(false)">全不选</button>
        <span id="bulkMailCount" style="font-size:12px;color:var(--color-text-dim);"></span>
      </div>
      <div id="bulkMailList" style="max-height:230px;overflow:auto;border:1px solid var(--color-border);border-radius:8px;">
        ${rows || '<div style="padding:14px;text-align:center;color:var(--color-text-dim);font-size:13px;">暂无可发送的注册用户（注册用户需先绑定邮箱）</div>'}
      </div>
      <div class="form-group" style="margin-top:10px;">
        <label class="form-label">邮件主题</label>
        <input class="input" id="bulkMailSubject" maxlength="120" placeholder="如：【俱乐部名】本周六赛事通知">
      </div>
      <div class="form-group" style="margin-top:8px;">
        <label class="form-label">邮件内容</label>
        <textarea id="bulkMailContent" rows="5" maxlength="5000" placeholder="输入邮件正文（支持换行）" style="width:100%;min-height:110px;padding:8px 10px;border-radius:8px;border:1px solid var(--color-border);background:var(--color-bg-2);color:var(--color-text);font-family:inherit;font-size:13px;line-height:1.6;resize:vertical;"></textarea>
      </div>
      <div class="bulk-hint" style="margin-top:8px;">逐封发送，收件人之间互不可见；发送结果与操作人会记入「操作日志」。请确认 SMTP 已在「系统设置 → 邮件服务」启用。</div>
    `,
    footer: `
      <button class="btn" onclick="closeModal()">取消</button>
      <button class="btn btn-primary" id="bulkMailSendBtn" onclick="sendBulkEmail()">✉️ 发送</button>
    `,
  });
  updateBulkEmailCount();
}
function _bulkEmailCheckboxes() { return Array.prototype.slice.call(document.querySelectorAll('.bulk-mail-ck')); }
function bulkEmailToggleAll(on) {
  _bulkEmailCheckboxes().forEach(cb => {
    const lab = cb.closest('label');
    if (!lab || lab.style.display !== 'none') cb.checked = !!on;
  });
  updateBulkEmailCount();
}
function filterBulkEmailList() {
  const q = (document.getElementById('bulkMailSearch').value || '').trim().toLowerCase();
  _bulkEmailCheckboxes().forEach(cb => {
    const lab = cb.closest('label');
    if (!lab) return;
    const txt = (lab.textContent || '').toLowerCase();
    lab.style.display = (!q || txt.indexOf(q) >= 0) ? '' : 'none';
  });
  updateBulkEmailCount();
}
function updateBulkEmailCount() {
  const el = document.getElementById('bulkMailCount');
  if (!el) return;
  const all = _bulkEmailCheckboxes();
  const sel = all.filter(cb => cb.checked).length;
  el.textContent = `已选 ${sel} / 共 ${all.length} 人`;
}
async function sendBulkEmail() {
  const ids = _bulkEmailCheckboxes().filter(cb => cb.checked).map(cb => cb.value);
  const subject = (document.getElementById('bulkMailSubject').value || '').trim();
  const content = (document.getElementById('bulkMailContent').value || '').trim();
  if (!ids.length) return showToast('请至少勾选一位收件用户', 'error');
  if (!subject) return showToast('请填写邮件主题', 'error');
  if (!content) return showToast('请填写邮件内容', 'error');
  const btn = document.getElementById('bulkMailSendBtn');
  if (btn) { btn.disabled = true; btn.textContent = '发送中…'; }
  try {
    const r = await adminApi('/api/admin/email/bulk', { method: 'POST', body: JSON.stringify({ userIds: ids, subject, content }) });
    closeModal();
    showToast(`发送完成：成功 ${r.sent} 封${r.failed ? `，失败 ${r.failed}` : ''}${r.skipped ? `，跳过 ${r.skipped}` : ''}`, r.failed ? 'warning' : 'success');
    if (Array.isArray(r.errors) && r.errors.length) {
      const detail = r.errors.slice(0, 8).map(e => `${e.nickname || e.id}：${e.error}`).join('\n');
      showModal({
        title: '部分发送结果',
        body: `<pre style="white-space:pre-wrap;font-size:12px;color:var(--color-text-dim);margin:0;line-height:1.7;">${escapeHtml(detail)}</pre>`,
        footer: '<button class="btn" onclick="closeModal()">知道了</button>',
      });
    }
  } catch (e) {
    if (btn) { btn.disabled = false; btn.textContent = '✉️ 发送'; }
    showToast(e.message || '发送失败', 'error');
  }
}

// 管理员管理 =======

// 当前登录管理员信息（verify 返回）
async function getCurrentAdminUsername() {
  try {
    const data = await adminApi('/api/admin/verify', { headers: { 'x-admin-token': localStorage.getItem(ADMIN_TOKEN_KEY) } });
    applyAdminIdentity(data);
    return data.username;
  } catch (e) { return null; }
}

// 当前登录管理员是否超级管理员
function isSuperAdminMe() {
  return currentIsSuperAdmin || currentAdminRole === 'superadmin' || currentAdminRole === 'owner';
}

// 加载并渲染管理员列表
async function loadAdminList() {
  const container = document.getElementById('adminListContainer');
  if (!container) return;
  try {
    const me = await getCurrentAdminUsername();
    currentAdminUsername = me;
    const isOwner = isSuperAdminMe();
    if (!__storeList.length) { try { await loadStoreList(); } catch (e) {} }
    const addBtn = document.getElementById('addAdminBtn');
    if (addBtn) addBtn.style.display = isOwner ? '' : 'none';
    const data = await adminApi('/api/admin/list');
    const admins = data.admins || [];
    if (admins.length === 0) {
      container.innerHTML = '<span style="color: var(--color-text-dim);">暂无管理员</span>';
      return;
    }
    let html = '<div class="table-scroll"><table class="data-table"><thead><tr><th>用户名</th><th>绑定手机号</th><th>绑定邮箱</th><th>角色</th><th>状态</th><th>最后登录</th><th class="ta-right">操作</th></tr></thead><tbody>';
    for (const a of admins) {
      const isOwnerAdmin = a.role === 'superadmin' || a.role === 'owner' || a.isSuperAdmin;
      const isMe = a.username === me;
      const disabled = !!a.disabled;
      const phone = a.phone || '';
      const email = a.email || '';
      const emailVerified = !!a.emailVerified;
      const canToggle = (!isOwnerAdmin && !isMe && isOwner);
      const canRemove = (isOwner && !isOwnerAdmin && !isMe);
      const canPhone = isOwner || isMe;
      const canEmail = isOwner || isMe;
      const menuItems = [];
      if (isOwner || isMe) menuItems.push({ label: '改密码', onclick: `showChangeAdminPasswordModal('${escapeAttr(a.username)}')` });
      if (canPhone) menuItems.push({ label: phone ? '改绑手机号' : '绑定手机号', cls: 'btn-primary', onclick: `showBindAdminPhoneModal('${escapeAttr(a.username)}', '${escapeAttr(phone)}')` });
      if (canEmail) menuItems.push({ label: a.email ? '改绑邮箱' : '绑定邮箱', cls: 'btn-info', onclick: `showBindAdminEmailModal('${escapeAttr(a.username)}', '${escapeAttr(a.email || '')}', ${!!a.emailVerified}, '${escapeAttr(phone)}')` });
      if (canToggle) menuItems.push(disabled
        ? { label: '启用', cls: 'btn-success', onclick: `toggleAdminStatus('${escapeAttr(a.username)}', false)` }
        : { label: '禁用', cls: 'btn-warning', onclick: `toggleAdminStatus('${escapeAttr(a.username)}', true)` });
      if (canRemove) menuItems.push({ label: '删除', cls: 'btn-danger', onclick: `confirmRemoveAdmin('${escapeAttr(a.username)}')` });
      const actionCell = menuItems.length
        ? `<td class="ta-right">${rowMenuHtml('adm_' + a.username, menuItems)}</td>`
        : `<td style="color:var(--color-text-dim);font-size:12px;">超管不可管理</td>`;
      html += `
        <tr style="${disabled ? 'opacity: .55;' : ''}">
          <td><strong>${escapeHtml(a.username)}</strong>${isMe ? ' <span class="badge badge-running">当前登录</span>' : ''}</td>
          <td>${phone ? `<span style="font-variant-numeric: tabular-nums;">&#128241; ${escapeHtml(phone)}</span>` : '<span style="color:var(--color-text-dim);">未绑定</span>'}</td>
          <td>${email ? `<span>&#128231; ${escapeHtml(email)}${emailVerified ? ' <span style="color:#2ecc71;font-size:11px;">✓</span>' : ' <span style="color:#e67e22;font-size:11px;">未验证</span>'}</span>` : '<span style="color:var(--color-text-dim);">未绑定</span>'}</td>
          <td>${isOwnerAdmin ? '<span class="badge" style="background: var(--color-gold); color: #1a1206;">👑 超级管理员</span>'
            : (a.role === 'storeadmin'
              ? `<span class="badge" style="background: var(--color-blue); color: #fff;">🏬 门店管理员</span><div style="font-size:11px;color:var(--color-text-dim);margin-top:2px;">${(a.storeIds || []).map(id => escapeHtml(storeNameOf(id) || id)).join('、') || '未绑定门店'}</div>`
              : '普通管理员')}</td>
          <td>${disabled ? '<span class="badge badge-finished">已禁用</span>' : '<span class="badge badge-running">正常</span>'}</td>
          <td style="color:var(--color-text-dim);">${a.lastLoginAt ? new Date(a.lastLoginAt).toLocaleString('zh-CN') : '-'}</td>
          ${actionCell}
        </tr>`;
    }
    html += '</tbody></table></div>';
    container.innerHTML = html;
  } catch (e) {
    container.innerHTML = `<span style="color: #e74c3c;">加载失败：${escapeHtml(e.message || e)}</span>`;
  }
}

async function toggleAdminStatus(username, disabled) {
  if (!isSuperAdminMe()) { showToast('仅超级管理员可操作', 'warning'); return; }
  try {
    await adminApi('/api/admin/toggle-admin-status', {
      method: 'POST',
      body: JSON.stringify({ username, disabled }),
    });
    showToast(disabled ? '管理员已禁用（该账号已强制下线）' : '管理员已启用', 'success');
    loadAdminList();
  } catch (e) {
    showToast(e.message, 'error');
  }
}

// 新增管理员：先验证超级管理员身份，通过后再打开表单（表单提交时携带一次性特权票据）
let pendingAddAdminSuperTicket = '';
async function showAddAdminModal() {
  if (!isSuperAdminMe()) { showToast('仅超级管理员可新增管理员', 'warning'); return; }
  try {
    const r = await requireSuperAuth('新增管理员');
    pendingAddAdminSuperTicket = r.superTicket;
  } catch (e) { pendingAddAdminSuperTicket = ''; return; }
  showAddAdminFormModal();
}

// 新增管理员表单弹窗（已通过超管身份验证）
async function showAddAdminFormModal() {
  // 门店列表：用于「门店管理员」绑定门店，按需加载
  if (!__storeList.length) { try { await loadStoreList(); } catch (e) {} }
  const storeCheckboxes = __storeList.map(s =>
    `<label style="display:flex;align-items:center;gap:6px;font-size:13px;padding:4px 0;">
       <input type="checkbox" class="aa_store_cb" value="${escapeAttr(s.id)}"> ${escapeHtml(s.name)}
     </label>`
  ).join('') || '<span style="font-size:12px;color:var(--color-text-dim);">暂无门店，请先在「门店管理」中新增门店</span>';
  showModal({
    title: '新增管理员',
    body: `
      <div class="form-group">
        <label class="form-label">角色</label>
        <select class="input" id="aa_role" onchange="onAddAdminRoleChange()">
          <option value="admin">普通管理员</option>
          <option value="storeadmin">门店管理员（仅本店财务与资产）</option>
        </select>
        <div class="bulk-hint" style="margin-top: 6px;">门店管理员仅能看到绑定门店的财务 / 订单 / 用户隔离资产；通用资产（月票 / 邀请函）可查看用于核销。</div>
      </div>
      <div class="form-group" id="aa_storeBox" style="margin-top: 10px; display: none;">
        <label class="form-label">绑定门店（可多选）</label>
        <div style="max-height: 160px; overflow: auto; padding: 2px 0;">${storeCheckboxes}</div>
      </div>
      <div class="form-group" style="margin-top: 10px;">
        <label class="form-label">用户名（至少 2 个字符）</label>
        <input class="input" id="aa_username" placeholder="例如: manager">
      </div>
      <div class="form-group" style="margin-top: 10px;">
        <label class="form-label">密码（至少 6 位）</label>
        <div class="pw-wrap"><input class="input" type="password" id="aa_password" placeholder="设置登录密码"><button type="button" class="pw-eye" onclick="togglePw('aa_password', this)" title="显示/隐藏">&#128065;</button></div>
      </div>
      <div class="form-group" style="margin-top: 10px;">
        <label class="form-label">绑定手机号（可选 · 11 位数字）</label>
        <input class="input" type="tel" maxlength="11" id="aa_phone" placeholder="绑定后可用手机号登录，也可稍后绑定">
        <div class="bulk-hint" style="margin-top: 6px;">手机号仅用于后台登录，不与其他账号共享；留空则暂时不绑定。</div>
      </div>
      <div class="form-group" style="margin-top: 10px;">
        <label class="form-label">绑定邮箱（可选 · 用于邮箱+密码/邮箱验证码登录）</label>
        <input class="input" type="email" id="aa_email" placeholder="例如 manager@qq.com，也可稍后在「我的邮箱」中绑定">
        <div class="bulk-hint" style="margin-top: 6px;">填入后需管理员在「我的邮箱」中通过验证码完成验证方可用于登录；留空则暂不绑定。</div>
      </div>
    `,
    footer: `
      <button class="btn" onclick="closeModal()">取消</button>
      <button class="btn btn-primary" onclick="submitAddAdmin()">确认新增</button>
    `,
  });
}
// 切换「普通 / 门店管理员」时显隐门店绑定区
function onAddAdminRoleChange() {
  const roleEl = document.getElementById('aa_role');
  const box = document.getElementById('aa_storeBox');
  if (roleEl && box) box.style.display = roleEl.value === 'storeadmin' ? '' : 'none';
}

async function submitAddAdmin() {
  const username = document.getElementById('aa_username').value.trim();
  const password = document.getElementById('aa_password').value;
  const phone = (document.getElementById('aa_phone').value || '').trim();
  const email = (document.getElementById('aa_email').value || '').trim();
  const roleEl = document.getElementById('aa_role');
  const role = roleEl && roleEl.value === 'storeadmin' ? 'storeadmin' : 'admin';
  if (username.length < 2) return showToast('用户名至少 2 个字符', 'error');
  if (password.length < 6) return showToast('密码至少 6 位', 'error');
  if (phone && !/^\d{11}$/.test(phone)) return showToast('手机号需为 11 位数字', 'error');
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return showToast('邮箱格式不正确', 'error');
  const bodyObj = { username, password, phone, email, role };
  if (role === 'storeadmin') {
    bodyObj.storeIds = Array.prototype.slice.call(document.querySelectorAll('.aa_store_cb:checked')).map(cb => cb.value);
    if (!bodyObj.storeIds.length) return showToast('请为门店管理员绑定至少一个门店', 'error');
  }
  try {
    await adminApi('/api/admin/add', { method: 'POST', body: JSON.stringify(bodyObj), headers: { 'x-super-ticket': pendingAddAdminSuperTicket } });
    pendingAddAdminSuperTicket = '';
    closeModal();
    showToast('管理员已新增' + (role === 'storeadmin' ? '（门店管理员）' : '') + (phone ? '（已绑定手机号）' : '') + (email ? '（已预填邮箱，待验证）' : ''), 'success');
    loadAdminList();
  } catch (e) {
    showToast(e.message || '新增失败', 'error');
  }
}

// =========================================================================
// 管理员手机号：绑定 / 更换（与邮箱流程保持一致 —— 换绑必须两次验证）
//  · 第一步：验证「当前已绑定渠道」的身份（当前手机号 或 已绑定邮箱，二者互补）
//  · 第二步：新手机号 + 手机验证码（服务端强制校验一次性票据）
//  · 短信服务未启用时自动放宽（与邮件未配置时的行为一致）
// =========================================================================
let adminPhoneCtx = { username: '', phone: '', email: '', ticket: '', via: 'phone', smsReady: false, step: 2, busy: false };

function maskPhoneUi(p) {
  const s = String(p || '');
  return /^\d{11}$/.test(s) ? s.slice(0, 3) + '****' + s.slice(7) : s;
}
function maskEmailUi(e) {
  const s = String(e || ''); const at = s.indexOf('@');
  if (at <= 0) return s;
  return (s.slice(0, at).length <= 2 ? s.slice(0, 1) + '***' : s.slice(0, 2) + '***') + s.slice(at);
}

// 兼容管理列表入口：为指定管理员绑定 / 更换手机号（与「我的手机号」共用同一套两步流程）
async function showBindAdminPhoneModal(username, phone) {
  let email = '', cur = phone || '';
  try {
    const data = await adminApi('/api/admin/list');
    const a = (data.admins || []).find(x => x.username === username);
    if (a) { email = a.email || ''; cur = a.phone || cur; }
  } catch (e) { /* 离线时沿用传入值 */ }
  let smsReady = false;
  try { const cfg = await adminApi('/api/config'); smsReady = typeof cfg.phoneAuth === 'boolean' ? cfg.phoneAuth : !!cfg.smsReady; } catch (e) { /* 按未就绪处理 */ }
  adminPhoneCtx = {
    username, phone: cur, email,
    ticket: '', via: cur ? 'phone' : 'email', smsReady, busy: false,
    step: (cur && smsReady) ? 1 : 2,
  };
  renderAdminPhoneModal();
}

// 侧边栏入口：加载当前账号信息 + 短信服务状态后打开弹层
async function showMyPhoneModal() {
  try {
    const data = await adminApi('/api/admin/list');
    const meName = currentAdminUsername || (await getCurrentAdminUsername());
    const me = (data.admins || []).find(a => a.username === meName);
    if (!me) return showToast('无法获取当前账号', 'error');
    let smsReady = false;
    try { const cfg = await adminApi('/api/config'); smsReady = typeof cfg.phoneAuth === 'boolean' ? cfg.phoneAuth : !!cfg.smsReady; } catch (e) { /* 离线时按未就绪处理 */ }
    adminPhoneCtx = {
      username: me.username, phone: me.phone || '', email: me.email || '',
      ticket: '', via: me.phone ? 'phone' : 'email', smsReady: smsReady, step: 2, busy: false,
    };
    // 已有手机号且短信就绪 → 必须先做身份验证（两次验证）
    if (me.phone && smsReady) adminPhoneCtx.step = 1;
    renderAdminPhoneModal();
  } catch (e) {
    showToast(e.message || '获取账号信息失败', 'error');
  }
}

function renderAdminPhoneModal() {
  const c = adminPhoneCtx;
  const hasPhone = !!c.phone;
  const step1 = c.step === 1;
  const body = step1 ? `
      <p class="modal-tip">为保护管理后台安全，更换手机号需先验证身份（可用<b>当前手机号</b>或<b>已绑定邮箱</b>），通过后再填写新手机号。</p>
      <div class="field-tip" style="margin:0 0 10px;">当前绑定：<b style="color:var(--color-text);">${escapeHtml(maskPhoneUi(c.phone) || '未绑定')}</b>${c.email ? ` ｜ 已绑定邮箱 <b style="color:var(--color-text);">${escapeHtml(maskEmailUi(c.email))}</b>` : ''}</div>
      <label class="form-label">验证方式</label>
      <div class="via-chips" id="ap_via_box">
        <div class="via-chip${c.via === 'phone' ? ' on' : ''}" data-via="phone"${c.phone ? ` onclick="adminPhoneSetVia('phone')"` : ' aria-disabled="true"'}>当前手机号</div>
        <div class="via-chip${c.via === 'email' ? ' on' : ''}" data-via="email"${c.email ? ` onclick="adminPhoneSetVia('email')"` : ' aria-disabled="true"'}>已绑定邮箱</div>
      </div>
      <div id="ap_via_tip" class="field-tip">验证码将发送到${c.via === 'phone' ? '当前手机号 ' + escapeHtml(maskPhoneUi(c.phone)) : '已绑定邮箱 ' + escapeHtml(maskEmailUi(c.email))}</div>
      <div class="code-row" style="margin-top:8px;">
        <input class="input" id="ap_oldCode" maxlength="8" placeholder="请输入验证码" autocomplete="one-time-code">
        <button class="btn btn-outline btn-code" onclick="adminPhoneSendCode()">获取验证码</button>
      </div>
      <div class="code-hint" id="ap_hint"></div>`
    : `
      <div style="font-size:13px;color:var(--color-text-dim);line-height:1.8;margin-bottom:10px;">
        绑定后可用「手机号 + 密码」或「手机验证码」登录管理后台（用户名仍可登录）。<br>
        ${hasPhone ? `当前已绑定：<b style="color:var(--color-text);">${escapeHtml(maskPhoneUi(c.phone))}</b>；输入新手机号即更换。` : '当前未绑定手机号。'}
        ${c.ticket ? '<br><span style="color:var(--color-green);">✓ 身份验证已通过（10 分钟内有效）</span>' : ''}
        ${c.smsReady ? '' : '<br><span style="color:var(--color-orange);">⚠ 短信服务未启用：本次不校验验证码，配置后可在「系统设置 → 短信验证码服务」启用。</span>'}
      </div>
      <div class="form-group">
        <label class="form-label">手机号（11 位数字；清空 = 解绑）</label>
        <input class="input" type="tel" maxlength="11" id="bp_phone" value="${escapeAttr(c.phone)}" placeholder="输入 11 位手机号" style="font-variant-numeric: tabular-nums;">
      </div>
      ${c.smsReady ? `
      <div class="form-group">
        <label class="form-label">手机验证码</label>
        <div style="display:flex;gap:8px;">
          <input class="input" id="bp_code" maxlength="8" placeholder="新手机号收到的验证码" style="flex:1;">
          <button class="btn" onclick="adminPhoneSendCode()">获取验证码</button>
        </div>
      </div>` : ''}
      ${hasPhone && c.smsReady && !c.ticket ? `
      <div style="font-size:12px;color:var(--color-orange);line-height:1.6;">
        提示：更换手机号需先完成身份验证，请点「上一步」验证当前手机号或已绑定邮箱。
      </div>` : ''}
    `;
  const footer = step1
    ? `<button class="btn" onclick="closeModal()">取消</button>
       <button class="btn btn-primary" onclick="adminPhoneVerifyIdentity()">验证身份，下一步</button>`
    : `<button class="btn" onclick="closeModal()">取消</button>
       ${hasPhone && c.smsReady && !c.ticket ? `<button class="btn" onclick="adminPhoneBack()">上一步（验证身份）</button>` : ''}
       <button class="btn btn-primary" onclick="submitAdminPhone()">保存</button>`;
  showModal({
    title: (hasPhone ? '更换手机号 - ' : '绑定手机号 - ') + c.username,
    body, footer,
  });
  const input = document.getElementById(step1 ? 'ap_oldCode' : 'bp_phone');
  if (input) setTimeout(() => { try { input.focus(); input.select && input.select(); } catch (e) { } }, 60);
}

// 切换验证方式：只切换胶囊选中态与提示文字，不重绘画布（避免清空已输入的验证码）
function adminPhoneSetVia(via) {
  const c = adminPhoneCtx;
  const v = via === 'email' ? 'email' : 'phone';
  if (v === 'email' && !c.email) return showToast('当前账号未绑定邮箱，无法用邮箱验证身份', 'warning');
  if (v === 'phone' && !c.phone) return showToast('当前账号未绑定手机号，无法用手机号验证身份', 'warning');
  c.via = v;
  const box = document.getElementById('ap_via_box');
  if (box) Array.prototype.forEach.call(box.querySelectorAll('.via-chip'), (el) => {
    el.classList.toggle('on', el.getAttribute('data-via') === v);
  });
  const label = document.getElementById('ap_via_tip');
  if (label) label.textContent = '验证码将发送到' + (v === 'phone' ? '当前手机号 ' + maskPhoneUi(c.phone) : '已绑定邮箱 ' + maskEmailUi(c.email));
}
function adminPhoneBack() {
  adminPhoneCtx.step = adminPhoneCtx.phone && adminPhoneCtx.smsReady ? 1 : 2;
  renderAdminPhoneModal();
}
// 发送验证码：第一步发给「当前渠道」，第二步发给「新手机号」（解绑时发给当前手机号）
async function adminPhoneSendCode() {
  const c = adminPhoneCtx;
  try {
    if (c.step === 1) {
      if (c.via === 'email') {
        if (!c.email) return showToast('当前账号未绑定邮箱', 'warning');
        await adminApi('/api/email/send-code', { method: 'POST', body: JSON.stringify({ email: c.email, purpose: 'admin-verify-for-phone', adminUsername: c.username }) });
        showToast('验证码已发送到 ' + maskEmailUi(c.email), 'success');
      } else {
        if (!c.phone) return showToast('当前账号未绑定手机号', 'warning');
        await adminApi('/api/phone/send-code', { method: 'POST', body: JSON.stringify({ phone: c.phone, purpose: 'admin-bind-old', adminUsername: c.username }) });
        showToast('验证码已发送到 ' + maskPhoneUi(c.phone), 'success');
      }
      return;
    }
    const val = ((document.getElementById('bp_phone') || {}).value || '').trim();
    if (val && !/^\d{11}$/.test(val)) return showToast('手机号需为 11 位数字', 'warning');
    if (!val) {
      if (!c.phone) return showToast('没有已绑定的手机号可解绑', 'warning');
      await adminApi('/api/phone/send-code', { method: 'POST', body: JSON.stringify({ phone: c.phone, purpose: 'admin-unbind', adminUsername: c.username }) });
      showToast('解绑验证码已发送到 ' + maskPhoneUi(c.phone), 'success');
    } else {
      await adminApi('/api/phone/send-code', { method: 'POST', body: JSON.stringify({ phone: val, purpose: 'admin-bind', adminUsername: c.username }) });
      showToast('验证码已发送到 ' + maskPhoneUi(val), 'success');
    }
  } catch (e) { setAdminCodeHint('ap_hint', e.message, 'error'); showToast(e.message || '发送失败', 'error'); }
}
// 第一步：验证当前身份 → 服务端签发一次性票据
async function adminPhoneVerifyIdentity() {
  const c = adminPhoneCtx;
  const code = ((document.getElementById('ap_oldCode') || {}).value || '').trim();
  if (!code) { setAdminCodeHint('ap_hint', '请输入验证码', 'error'); return showToast('请输入验证码', 'warning'); }
  try {
    const r = await adminApi('/api/admin/verify-identity', { method: 'POST', body: JSON.stringify({ username: c.username, target: 'phone', via: c.via, code }) });
    c.ticket = r.changeTicket;
    c.step = 2;
    setAdminCodeHint('ap_hint', '', '');
    showToast('身份验证通过，请填写新手机号', 'success');
    renderAdminPhoneModal();
  } catch (e) { setAdminCodeHint('ap_hint', e.message, 'error'); showToast(e.message || '验证失败', 'error'); }
}
// 第二步：保存（携带票据；短信未就绪时放宽）
async function submitAdminPhone() {
  const c = adminPhoneCtx;
  const phone = ((document.getElementById('bp_phone') || {}).value || '').trim();
  if (phone && !/^\d{11}$/.test(phone)) return showToast('手机号需为 11 位数字', 'error');
  const code = c.smsReady ? ((document.getElementById('bp_code') || {}).value || '').trim() : '';
  if (c.smsReady && !code) return showToast('请输入手机验证码', 'warning');
  try {
    await adminApi('/api/admin/bind-phone', {
      method: 'POST',
      body: JSON.stringify({ username: c.username, phone, code, changeTicket: c.ticket }),
    });
    closeModal();
    showToast(phone ? '手机号已更新' : '已解绑手机号', 'success');
    if (typeof loadAdminList === 'function' && document.getElementById('adminListContainer')) loadAdminList();
  } catch (e) { showToast(e.message || '操作失败', 'error'); }
}

// 管理员邮箱换绑身份票据（第一步验证身份后由服务端签发，第二步换绑时携带）
let adminEmailChangeTicket = null;
let adminEmailChangeCtx = { username: '', email: '', phone: '', via: 'email' };

// 打开「绑定 / 更换邮箱」：先按 username 从管理员列表取权威资料（邮箱 / 验证状态 / 手机号）。
// 调用方传入的参数只作离线兜底 —— 侧边栏入口曾漏传手机号，导致「已绑定手机号」渠道不出现。
async function showBindAdminEmailModal(username, emailArg, emailVerifiedArg, phoneArg) {
  adminEmailChangeTicket = null;
  let email = emailArg || '', emailVerified = !!emailVerifiedArg, phone = phoneArg || '';
  try {
    const data = await adminApi('/api/admin/list');
    const rec = (data.admins || []).find(x => String(x.username).trim() === String(username).trim());
    if (rec) { email = rec.email || ''; emailVerified = !!rec.emailVerified; phone = rec.phone || ''; }
  } catch (e) { /* 离线：退回调用方传入的值 */ }
  adminEmailChangeCtx = { username, email: email, phone: phone, via: 'email' };
  const hasEmail = !!email;
  if (!hasEmail) {
    showModal({
      title: '绑定邮箱 - ' + username,
      body: `
      <p class="modal-tip">绑定后可用「邮箱 + 密码」登录管理后台（用户名仍可登录）。当前未绑定邮箱。</p>
      <label class="form-label">邮箱</label>
      <input class="input" type="email" id="bea_email" placeholder="例如 admin@qq.com" autocomplete="off">
      <label class="form-label" style="margin-top:8px;">邮箱验证码</label>
      <div class="code-row">
        <input class="input" id="bea_code" placeholder="邮箱验证码" maxlength="6" autocomplete="one-time-code">
        <button class="btn btn-outline btn-code" type="button" id="bea_sendcode" onclick="sendBindAdminEmailCode('${escapeAttr(username)}')">获取验证码</button>
      </div>
      <div class="code-hint" id="bea_hint"></div>
      <div style="font-size:11px;color:var(--color-text-dim);line-height:1.6;">需先在「系统设置 → 邮件服务」配置 SMTP。</div>
    `,
      footer: `
      <button class="btn" onclick="closeModal()">取消</button>
      <button class="btn btn-primary" onclick="submitBindAdminEmail('${escapeAttr(username)}', 'bind')">确认绑定</button>
    `,
    });
    setTimeout(() => { const i = document.getElementById('bea_email'); if (i) { i.focus(); i.select(); } }, 60);
    return;
  }
  // 已绑定：第一步先验证身份（当前邮箱 或 已绑定手机号，二选一，与更换手机号流程完全一致）
  const hasPhone = !!adminEmailChangeCtx.phone;
  adminEmailChangeCtx.via = 'email';
  showModal({
    title: '更换邮箱（1/2）· 身份验证 - ' + username,
    body: `
      <p class="modal-tip">为保护管理后台安全，更换邮箱需先验证身份（可用<b>当前邮箱</b>或<b>已绑定手机号</b>），通过后再填写新邮箱。</p>
      <div class="field-tip" style="margin:0 0 10px;">当前已绑定：<b style="color:var(--color-text);">${escapeHtml(email)}</b>${emailVerified ? ' <span style="color:var(--color-green);">✓已验证</span>' : ' <span style="color:var(--color-orange);">未验证</span>'}${hasPhone ? ` ｜ 手机号 <b style="color:var(--color-text);">${escapeHtml(maskPhoneUi(adminEmailChangeCtx.phone))}</b>` : ''}</div>
      <label class="form-label">验证方式</label>
      <div class="via-chips" id="aea_via_box">
        <div class="via-chip on" data-via="email" onclick="adminEmailSetVia('email')">当前邮箱</div>
        ${hasPhone ? `<div class="via-chip" data-via="phone" onclick="adminEmailSetVia('phone')">已绑定手机号</div>` : ''}
      </div>
      <div id="aea_via_tip" class="field-tip">验证码将发送到当前邮箱 ${escapeHtml(maskEmailUi(email))}</div>
      <div class="code-row" style="margin-top:8px;">
        <input class="input" id="aea_code" maxlength="6" placeholder="当前邮箱收到的验证码" autocomplete="one-time-code">
        <button class="btn btn-outline btn-code" type="button" id="aea_sendcode" onclick="sendAdminEmailIdentityCode('${escapeAttr(username)}')">获取验证码</button>
      </div>
      <div class="code-hint" id="aea_hint"></div>
      <div style="font-size:11px;color:var(--color-text-dim);line-height:1.6;">邮箱收码需先在「系统设置 → 邮件服务」配置 SMTP；手机号收码需已配置短信验证码服务。</div>
    `,
    footer: `
      <button class="btn" onclick="closeModal()">取消</button>
      <button class="btn btn-primary" onclick="verifyAdminEmailIdentity('${escapeAttr(username)}')">验证身份，下一步</button>
    `,
  });
}

// 验证码行的常驻结果提示（只靠 toast，用户会以为「点了没反应」）
function setAdminCodeHint(id, msg, type) {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = msg || '';
  el.className = 'code-hint' + (type === 'success' ? ' ok' : type === 'error' ? ' err' : '');
}

// 切换验证方式：只切换胶囊选中态与提示文字，不重绘弹窗（避免清空已输入的验证码）
function adminEmailSetVia(via) {
  const c = adminEmailChangeCtx;
  const v = via === 'phone' ? 'phone' : 'email';
  if (v === 'phone' && !c.phone) return showToast('当前账号未绑定手机号，无法用手机号验证身份', 'warning');
  if (v === 'email' && !c.email) return showToast('当前账号未绑定邮箱，无法用邮箱验证身份', 'warning');
  c.via = v;
  const box = document.getElementById('aea_via_box');
  if (box) Array.prototype.forEach.call(box.querySelectorAll('.via-chip'), (el) => {
    el.classList.toggle('on', el.getAttribute('data-via') === v);
  });
  const tip = document.getElementById('aea_via_tip');
  if (tip) tip.textContent = v === 'phone'
    ? '验证码将发送到已绑定手机号 ' + maskPhoneUi(c.phone)
    : '验证码将发送到当前邮箱 ' + maskEmailUi(c.email);
  const code = document.getElementById('aea_code');
  if (code) code.placeholder = v === 'phone' ? '手机收到的验证码' : '当前邮箱收到的验证码';
}

// 第一步：按所选渠道给「当前身份」发验证码（邮箱 → admin-bind-old；手机号 → admin-verify-for-email）
async function sendAdminEmailIdentityCode(username) {
  const c = adminEmailChangeCtx;
  const via = c.via === 'phone' ? 'phone' : 'email';
  try {
    if (via === 'phone') {
      if (!c.phone) return showToast('当前账号未绑定手机号', 'warning');
      await adminApi('/api/phone/send-code', { method: 'POST', body: JSON.stringify({ phone: c.phone, purpose: 'admin-verify-for-email', adminUsername: username }) });
      showToast('身份验证码已发送到 ' + maskPhoneUi(c.phone), 'success');
    } else {
      if (!c.email) return showToast('当前账号未绑定邮箱', 'warning');
      await adminApi('/api/email/send-code', { method: 'POST', body: JSON.stringify({ purpose: 'admin-bind-old', email: c.email, adminUsername: username }) });
      showToast('身份验证码已发送到 ' + maskEmailUi(c.email), 'success');
    }
    startAdminCodeCountdown('aea_sendcode');
  } catch (e) { showToast(e.message || '发送失败', 'error'); }
}

// 第一步提交：验证通过 → 服务端签发一次性票据 → 进入第二步
async function verifyAdminEmailIdentity(username) {
  const c = adminEmailChangeCtx;
  const via = c.via === 'phone' ? 'phone' : 'email';
  const code = ((document.getElementById('aea_code') || {}).value || '').trim();
  if (!code) return showToast(via === 'phone' ? '请输入手机收到的验证码' : '请输入当前邮箱收到的验证码', 'warning');
  try {
    const data = await adminApi('/api/admin/verify-identity', { method: 'POST', body: JSON.stringify({ username, target: 'email', via, code }) });
    adminEmailChangeTicket = data.changeTicket;
    adminEmailChangeCtx.via = via;
    setAdminCodeHint('aea_hint', '', '');
    showToast('身份验证通过，请填写新邮箱', 'success');
    renderAdminEmailStep2(username);
  } catch (e) { setAdminCodeHint('aea_hint', e.message, 'error'); showToast(e.message || '身份验证失败', 'error'); }
}

// 第二步：填写并验证新邮箱
function renderAdminEmailStep2(username) {
  const cur = adminEmailChangeCtx.email || '';
  const viaLabel = adminEmailChangeCtx.via === 'phone' ? '已绑定手机号' : '当前邮箱';
  showModal({
    title: '更换邮箱（2/2）· 填写新邮箱 - ' + username,
    body: `
      <p class="modal-tip">身份已验证 <span style="color:var(--color-green);">✓</span>（用${viaLabel}验证）　当前邮箱：<b style="color:var(--color-text);">${escapeHtml(cur)}</b></p>
      <label class="form-label">新邮箱</label>
      <input class="input" type="email" id="bea_email" placeholder="例如 admin@qq.com" autocomplete="off">
      <label class="form-label" style="margin-top:8px;">新邮箱收到的验证码</label>
      <div class="code-row">
        <input class="input" id="bea_code" placeholder="新邮箱收到的验证码" maxlength="6" autocomplete="one-time-code">
        <button class="btn btn-outline btn-code" type="button" id="bea_sendcode" onclick="sendBindAdminEmailCode('${escapeAttr(username)}')">获取验证码</button>
      </div>
      <div class="code-hint" id="bea_hint"></div>
      <p class="modal-tip" style="margin-top:10px;">更换成功后，原邮箱会收到一封变更提醒邮件。</p>
      <button class="btn btn-warning" style="margin-top:8px;" onclick="submitBindAdminEmail('${escapeAttr(username)}', 'unbind')">解绑当前邮箱</button>
    `,
    footer: `
      <button class="btn" onclick="closeModal()">取消</button>
      <button class="btn btn-primary" onclick="submitBindAdminEmail('${escapeAttr(username)}', 'bind')">确认更换</button>
    `,
  });
  setTimeout(() => { const i = document.getElementById('bea_email'); if (i) i.focus(); }, 60);
}

// 发送新邮箱验证码（第二步）
async function sendBindAdminEmailCode(username) {
  const email = ((document.getElementById('bea_email') || {}).value || '').trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return showToast('请输入正确的邮箱地址', 'error');
  if (adminEmailChangeCtx.email && email.toLowerCase() === adminEmailChangeCtx.email.toLowerCase()) {
    return showToast('新邮箱与当前邮箱相同，无需更换', 'warning');
  }
  try {
    await adminApi('/api/email/send-code', { method: 'POST', body: JSON.stringify({ purpose: 'admin-bind', email, adminUsername: username }) });
    showToast('验证码已发送到邮箱，请查收', 'success');
    startAdminCodeCountdown('bea_sendcode');
  } catch (e) { showToast(e.message || '发送失败', 'error'); }
}

// 管理员绑定/换绑/解绑邮箱（mode: 'bind' | 'unbind'）
async function submitBindAdminEmail(username, mode) {
  const emailEl = document.getElementById('bea_email');
  const codeEl = document.getElementById('bea_code');
  const email = ((emailEl || {}).value || '').trim();
  const code = ((codeEl || {}).value || '').trim();
  if (mode === 'unbind') {
    const payload = { username };
    // 已通过身份验证（换绑流程第一步）时用一次性票据即可解绑，无需重复收码
    if (adminEmailChangeTicket) payload.changeTicket = adminEmailChangeTicket;
    else if (code) payload.code = code;
    else return showToast('请先验证当前邮箱身份', 'error');
    try {
      await adminApi('/api/admin/unbind-email', { method: 'POST', body: JSON.stringify(payload) });
      adminEmailChangeTicket = null;
      closeModal();
      showToast('已解绑邮箱', 'success');
      if (typeof loadAdminList === 'function' && document.getElementById('adminListContainer')) loadAdminList();
    } catch (e) { showToast(e.message || '解绑失败', 'error'); }
    return;
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { setAdminCodeHint('bea_hint', '请输入正确的邮箱地址', 'error'); return showToast('请输入正确的邮箱地址', 'error'); }
  if (!code) { setAdminCodeHint('bea_hint', '请输入邮箱验证码', 'error'); return showToast('请输入邮箱验证码', 'error'); }
  const payload = { username, email, code };
  if (adminEmailChangeTicket) payload.changeTicket = adminEmailChangeTicket;
  try {
    const data = await adminApi('/api/admin/bind-email', { method: 'POST', body: JSON.stringify(payload) });
    adminEmailChangeTicket = null;
    closeModal();
    showToast('邮箱绑定成功，可用邮箱登录', 'success');
    if (typeof loadAdminList === 'function' && document.getElementById('adminListContainer')) loadAdminList();
  } catch (e) { setAdminCodeHint('bea_hint', e.message, 'error'); showToast(e.message || '绑定失败', 'error'); }
}

// 60 秒倒计时（与 player 端共用语义）
function startAdminCodeCountdown(btnId) {
  const btn = document.getElementById(btnId);
  if (!btn) return;
  let left = 60;
  btn.disabled = true;
  const orig = btn.textContent;
  const tick = () => {
    if (left <= 0) { btn.disabled = false; btn.textContent = orig; return; }
    btn.textContent = left + 's 后重发';
    left -= 1;
    setTimeout(tick, 1000);
  };
  tick();
}

// 当前登录管理员绑定 / 修改自己的邮箱（侧边栏入口）
async function showMyEmailModal() {
  try {
    const data = await adminApi('/api/admin/list');
    const meName = currentAdminUsername || (await getCurrentAdminUsername());
    const me = (data.admins || []).find(a => a.username === meName);
    if (!me) return showToast('无法获取当前账号', 'error');
    showBindAdminEmailModal(me.username, me.email || '', !!me.emailVerified, me.phone || '');
  } catch (e) {
    showToast(e.message || '获取账号信息失败', 'error');
  }
}

// 修改密码弹窗
function showChangeAdminPasswordModal(username) {
  showModal({
    title: `修改密码 - ${username}`,
    body: `
      ${username === currentAdminUsername ? '' : '<div style="font-size: 13px; color: var(--color-gold); margin-bottom: 8px;">作为超级管理员，您可以重置该管理员的密码</div>'}
      <div class="form-group">
        <label class="form-label">新密码（至少 6 位）</label>
        <div class="pw-wrap"><input class="input" type="password" id="cp_password" placeholder="输入新密码"><button type="button" class="pw-eye" onclick="togglePw('cp_password', this)" title="显示/隐藏">&#128065;</button></div>
      </div>
    `,
    footer: `
      <button class="btn" onclick="closeModal()">取消</button>
      <button class="btn btn-primary" onclick="submitChangeAdminPassword('${escapeAttr(username)}')">确认修改</button>
    `,
  });
}

async function submitChangeAdminPassword(username) {
  const password = document.getElementById('cp_password').value;
  if (password.length < 6) return showToast('密码至少 6 位', 'error');
  try {
    const r = await adminApi('/api/admin/change-password', { method: 'POST', body: JSON.stringify({ username, password }) });
    if (r.token) {
      // 修改的是自己的密码 → 刷新本地 token 保持会话
      localStorage.setItem(ADMIN_TOKEN_KEY, r.token);
    }
    closeModal();
    showToast('密码已修改', 'success');
  } catch (e) {
    showToast(e.message || '修改失败', 'error');
  }
}

function showMyPasswordModal() {
  showModal({
    title: '修改我的密码',
    body: `
      <div class="form-group">
        <label class="form-label">新密码（至少 6 位）</label>
        <div class="pw-wrap">
          <input class="input" type="password" id="mycp_password" placeholder="输入新密码" autocomplete="new-password">
          <button type="button" class="pw-eye" onclick="togglePw('mycp_password', this)" title="显示/隐藏">&#128065;</button>
        </div>
      </div>
    `,
    footer: `
      <button class="btn" onclick="closeModal()">取消</button>
      <button class="btn btn-primary" onclick="submitMyPassword()">确认修改</button>
    `,
  });
}

async function submitMyPassword() {
  const password = document.getElementById('mycp_password').value;
  if (password.length < 6) return showToast('密码至少 6 位', 'error');
  try {
    const me = await getCurrentAdminUsername();
    if (!me) return showToast('无法获取当前账号', 'error');
    const r = await adminApi('/api/admin/change-password', { method: 'POST', body: JSON.stringify({ username: me, password }) });
    if (r.token) localStorage.setItem(ADMIN_TOKEN_KEY, r.token);
    closeModal();
    showToast('密码已修改', 'success');
  } catch (e) {
    showToast(e.message || '修改失败', 'error');
  }
}

// 删除管理员确认
function confirmRemoveAdmin(username) {
  showConfirmModal('删除管理员', `确定要删除管理员「${escapeHtml(username)}」吗？删除后该账号将无法登录。`, async () => {
    try {
      await adminApi('/api/admin/remove', { method: 'POST', body: JSON.stringify({ username }) });
      showToast('管理员已删除', 'success');
      loadAdminList();
    } catch (e) {
      showToast(e.message || '删除失败', 'error');
    }
  });
}

// 在页面上填充手机可访问的选手端地址
async function fillPlayerUrlDisplay() {
  const codeEl = document.getElementById('playerUrlCode');
  if (!codeEl) return;
  try {
    const base = await getPublicBaseUrl();
    codeEl.textContent = base + '/';
    codeEl.style.cursor = 'pointer';
    codeEl.title = '点击复制';
    codeEl.onclick = () => {
      navigator.clipboard && navigator.clipboard.writeText(base + '/')
        .then(() => showToast('已复制选手端地址'))
        .catch(() => {});
    };
  } catch (e) {
    codeEl.textContent = adminApiBase() + '/';
  }
}

// 比赛操作 =======
function selectTournament(id) {
  Store.setActiveTournament(id);
  currentTournamentId = id;
  Store.broadcastUpdate(id);
  showToast('已切换比赛', 'success');
  navigateTo('dashboard');
}

function duplicateTournament(id) {
  const t = Store.duplicateTournament(id);
  if (t) {
    currentTournamentId = t.id;
    Store.broadcastUpdate(t.id);
    logLocalOp('duplicate_tournament', `复制比赛「${t.name}」`, t.name);
    showToast('比赛已复制', 'success');
    navigateTo('dashboard');
  }
}

function confirmDelete(id) {
  if (!isSuperAdminMe()) {
    showToast('仅超级管理员可删除比赛', 'warning');
    return;
  }
  showConfirmModal('确认删除', '删除后无法恢复，确定要删除这场比赛吗？', () => {
    const dt = Store.getTournament(id);
    Store.deleteTournament(id);
    logLocalOp('delete_tournament', `删除比赛「${dt ? dt.name : id}」`, dt ? dt.name : id);
    if (currentTournamentId === id) {
      currentTournamentId = Store.getActiveTournamentId();
    }
    // 广播删除消息（携带 id），服务器同步删除镜像，选手端/大屏立即消失
    SyncManager.broadcast({ type: 'tournament_deleted', id, deletedAt: Date.now() });
    showToast('比赛已删除', 'success');
    navigateTo('dashboard');
  });
}

function startCurrentTournament(id) {
  const t = id ? Store.getTournament(id) : Store.getActiveTournament();
  if (!t) return;
  if (t.status !== 'pending') return showToast('比赛不在待开始状态', 'warning');
  if (!t.players || t.players.length === 0) {
    showConfirmModal('选手为空', '当前比赛还没有添加选手，确定要开始吗？', () => {
      Store.startTournament(t.id);
      logLocalOp('start_tournament', `开赛：「${t.name}」（${t.players.length} 人）`, t.name);
      Store.broadcastUpdate(t.id);
      showToast('比赛已开始', 'success');
      if (!id) navigateTo('tournament');
      else renderDashboard(document.getElementById('headerActions'), document.getElementById('mainBody'));
    });
    return;
  }
  Store.startTournament(t.id);
  logLocalOp('start_tournament', `开赛：「${t.name}」（${t.players.length} 人）`, t.name);
  Store.broadcastUpdate(t.id);
  showToast('比赛已开始', 'success');
  if (!id) navigateTo('tournament');
  else renderDashboard(document.getElementById('headerActions'), document.getElementById('mainBody'));
}

// 从赛事总览卡片直接开始比赛（无需先手动「选中」）
function startTournamentFromCard(id) {
  const t = Store.getTournament(id);
  if (!t) return showToast('比赛不存在', 'error');
  if (t.status !== 'pending') return showToast('比赛不在待开始状态', 'warning');
  Store.setActiveTournament(id);
  currentTournamentId = id;
  Store.broadcastUpdate(id);
  startCurrentTournament(id);
}

function pauseCurrentTournament(id) {
  const t = id ? Store.getTournament(id) : Store.getActiveTournament();
  if (!t) return;
  Store.pauseTournament(t.id);
  Store.broadcastUpdate(t.id);
  logLocalOp('pause_tournament', `暂停比赛「${t.name}」（${t.players ? t.players.length : 0} 人）`, t.name);
  showToast('比赛已暂停', 'warning');
  if (!id) renderTournamentControl(document.getElementById('headerActions'), document.getElementById('mainBody'));
  else renderDashboard(document.getElementById('headerActions'), document.getElementById('mainBody'));
}

function resumeCurrentTournament(id) {
  const t = id ? Store.getTournament(id) : Store.getActiveTournament();
  if (!t) return;
  Store.resumeTournament(t.id);
  Store.broadcastUpdate(t.id);
  logLocalOp('resume_tournament', `继续比赛「${t.name}」`, t.name);
  showToast('比赛已恢复', 'success');
  if (!id) renderTournamentControl(document.getElementById('headerActions'), document.getElementById('mainBody'));
  else renderDashboard(document.getElementById('headerActions'), document.getElementById('mainBody'));
}

function nextLevelCurrent(id) {
  const t = id ? Store.getTournament(id) : Store.getActiveTournament();
  if (!t) return;
  Store.nextLevel(t.id);
  Store.broadcastUpdate(t.id);
  if (!id) renderTournamentControl(document.getElementById('headerActions'), document.getElementById('mainBody'));
  else renderDashboard(document.getElementById('headerActions'), document.getElementById('mainBody'));
}

function prevLevelCurrent(id) {
  const t = id ? Store.getTournament(id) : Store.getActiveTournament();
  if (!t) return;
  Store.prevLevel(t.id);
  Store.broadcastUpdate(t.id);
  if (!id) renderTournamentControl(document.getElementById('headerActions'), document.getElementById('mainBody'));
  else renderDashboard(document.getElementById('headerActions'), document.getElementById('mainBody'));
}

function resetTimerCurrent(id) {
  const t = id ? Store.getTournament(id) : Store.getActiveTournament();
  if (!t) return;
  Store.resetLevelTimer(t.id);
  Store.broadcastUpdate(t.id);
  if (!id) renderTournamentControl(document.getElementById('headerActions'), document.getElementById('mainBody'));
  else renderDashboard(document.getElementById('headerActions'), document.getElementById('mainBody'));
}

function fastForwardCurrent(seconds, id) {
  const t = id ? Store.getTournament(id) : Store.getActiveTournament();
  if (!t) return;
  Store.fastForwardTimer(t.id, seconds);
  Store.broadcastUpdate(t.id);
  showToast(`已快进 ${seconds} 秒`, 'success');
  if (!id) renderTournamentControl(document.getElementById('headerActions'), document.getElementById('mainBody'));
  else renderDashboard(document.getElementById('headerActions'), document.getElementById('mainBody'));
}

function finishCurrentTournament(id) {
  const tid = id || (Store.getActiveTournament() || {}).id;
  if (!tid) return;
  const name = (Store.getTournament(tid) || {}).name || '这场比赛';
  showConfirmModal('结束比赛', `结束后将无法继续操作，确定要结束「${escapeHtml(name)}」吗？`, () => {
    Store.finishTournament(tid); // 结算：为本地会员按名次发放奖励门票/月票并写流水
    Store.broadcastUpdate(tid);
    logLocalOp('finish_tournament', `结束比赛「${name}」并结算本地会员奖励`, name);
    showToast('比赛已结束', 'success');
    if (!id) navigateTo('tournament');
    else renderDashboard(document.getElementById('headerActions'), document.getElementById('mainBody'));
  });
}

// 选手操作 =======
// 比赛结束后禁止一切选手变更操作（添加/报名/淘汰/复活/Rebuy/Addon/改筹码/换桌/并桌/退赛/编辑）
function guardFinished(tid) {
  const t = Store.getTournament(tid);
  if (t && t.status === 'finished') {
    showToast('比赛已结束，无法操作选手', 'error');
    return true;
  }
  return false;
}

function showAddPlayerModal() {
  const t = Store.getActiveTournament();
  if (!t) return;
  if (guardFinished(t.id)) return;

  showModal({
    title: '手动添加选手',
    body: `
      <div class="form-group">
        <label class="form-label">昵称</label>
        <input class="input" id="ap_name" placeholder="输入姓名" autofocus>
      </div>
      <div class="form-row">
        <div class="form-group">
          <label class="form-label">电话 (选填)</label>
          <input class="input" id="ap_phone" placeholder="手机号">
        </div>
        <div class="form-group">
          <label class="form-label">初始筹码</label>
          <input class="input" type="number" id="ap_stack" value="${t.startingStack}">
        </div>
      </div>
      <div class="form-group">
        <div class="bulk-hint">手动添加用于现金入座（不扣会员余额/门票），桌位将自动分配（每桌 ${t.tableSize || MAX_TABLE_SIZE_DEFAULT} 人）。</div>
      </div>
    `,
    footer: `
      <button class="btn" onclick="closeModal()">取消</button>
      <button class="btn btn-primary" onclick="addPlayerFromForm('${t.id}')">添加</button>
    `,
  });
}

function addPlayerFromForm(tid) {
  if (guardFinished(tid)) return;
  const name = document.getElementById('ap_name').value.trim();
  if (!name) {
    showToast('请输入昵称', 'error');
    return;
  }
  Store.addPlayer(tid, {
    name,
    phone: document.getElementById('ap_phone').value.trim(),
    stack: parseInt(document.getElementById('ap_stack').value) || 0,
  });
  Store.broadcastUpdate(tid);
  closeModal();
  showToast('选手已添加', 'success');
  renderPlayerManagement(document.getElementById('headerActions'), document.getElementById('mainBody'));
}

// 免票白名单（按赛事类型免报名门票；月赛/冠军赛/邀请赛不豁免；Rebuy/Addon 仍照常扣门票） =======
const WHITELIST_REASON_PRESETS = ['周赛冠军', '月赛冠军', '娱乐赛冠军', '特邀嘉宾', '年度最佳选手'];

function wlTypeLabel(id) {
  if (id === 'daily') return '日赛';
  if (id === 'weekly') return '周赛';
  if (id === 'master') return '大师赛';
  if (id === 'entertainment') return '娱乐赛（全部）';
  const ent = (typeof ENTERTAINMENT_STRUCTURES !== 'undefined' && ENTERTAINMENT_STRUCTURES) ? ENTERTAINMENT_STRUCTURES[id] : null;
  return ent ? ent.name : id;
}
function wlTypesOf(e) {
  return (Store && typeof Store.normalizeWhitelistTypes === 'function') ? Store.normalizeWhitelistTypes(e && e.types) : [];
}
function wlTypesText(e) {
  if (!e || !Array.isArray(e.types)) return '全部可免赛事（不含特殊赛）';
  const list = wlTypesOf(e);
  if (!list.length) return '未选择';
  const names = list.map(wlTypeLabel);
  return names.length <= 3 ? names.join('、') : names.slice(0, 3).join('、') + ` 等 ${names.length} 类`;
}
function wlTypeCheckbox(id, selected, label) {
  return `<label class="cb-trow${selected ? ' on' : ''}"><input type="checkbox" name="wl_type" value="${escapeAttr(id)}"${selected ? ' checked' : ''}><span class="cb-tname">${escapeHtml(label || wlTypeLabel(id))}</span></label>`;
}
function wlTypeRowsHtml(entry) {
  const selected = entry ? wlTypesOf(entry) : ['daily', 'weekly', 'master', 'entertainment'];
  const has = (id) => selected.indexOf(id) >= 0;
  let html = '<div class="cb-thint">可多选：仅对勾选类型的<b>报名门票</b>生效；冠军赛 / 月赛 / 邀请赛需要冠军卡 / 月票 / 邀请函，不能勾选、不能豁免。</div>';
  html += '<div class="cb-typegrid">';
  html += wlTypeCheckbox('daily', has('daily'));
  html += wlTypeCheckbox('weekly', has('weekly'));
  html += wlTypeCheckbox('master', has('master'));
  html += wlTypeCheckbox('entertainment', has('entertainment'));
  const cats = (typeof ENTERTAINMENT_CATEGORIES !== 'undefined' && ENTERTAINMENT_CATEGORIES) ? ENTERTAINMENT_CATEGORIES : {};
  const structs = (typeof ENTERTAINMENT_STRUCTURES !== 'undefined' && ENTERTAINMENT_STRUCTURES) ? ENTERTAINMENT_STRUCTURES : {};
  Object.keys(cats).forEach(cat => {
    const items = Object.keys(structs).filter(k => structs[k] && structs[k].category === cat);
    if (!items.length) return;
    html += `<div class="wl-cat-title">${escapeHtml(cats[cat])}</div>`;
    items.forEach(k => { html += wlTypeCheckbox(k, has(k), structs[k].name); });
  });
  return html + '</div>';
}

function wlDateStr(d) {
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function whitelistStatusOf(e) {
  const today = wlDateStr(new Date());
  const start = e.startDate ? String(e.startDate).slice(0, 10) : '';
  const end = e.endDate ? String(e.endDate).slice(0, 10) : '';
  if (start && today < start) return { text: '未生效', cls: 'badge-pending' };
  if (end && today > end) return { text: '已过期', cls: 'badge-eliminated' };
  return { text: '生效中', cls: 'badge-success' };
}

function renderWhitelist(headerActions, mainBody) {
  if (!headerActions || !mainBody) return;
  const canEditWl = isSuperAdminMe();
  headerActions.innerHTML = canEditWl
    ? `<button class="btn btn-primary" onclick="showWhitelistModal()">&#10133; 添加白名单</button>`
    : '';
  const list = Store.getWhitelist();
  const intro = `
    <div class="control-panel" style="padding: 14px 20px;">
      <div style="font-size: 15px; font-weight: 600;">免票白名单（共 ${list.length} 人）${canEditWl ? '' : '<span class="badge badge-registered" style="margin-left:8px;">仅超级管理员可增删改</span>'}</div>
      <div style="font-size: 12px; color: var(--color-text-dim); margin-top: 6px; line-height: 1.8;">
        &#10024; 白名单会员只对<b>所选赛事类型</b>免报名门票；日赛、周赛、大师赛、娱乐赛可多选。<br>
        🏆 冠军赛 / 📅 月赛 / 📩 邀请赛需要冠军卡 / 月票 / 邀请函，白名单<b>不能豁免</b>，也不可勾选。<br>
        Rebuy / 附加买入仍按赛事设置正常扣门票；支持生效日期与到期日期，到期留空 = 长期有效。<br>
        报名流水写明免票原因，选手列表与大屏同步显示，便于追溯。
        ${canEditWl ? '' : '<br><span style="color:var(--color-text-dim);">白名单的添加 / 编辑 / 删除仅超级管理员可操作。</span>'}
      </div>
    </div>`;

  if (!list.length) {
    mainBody.innerHTML = intro + `
      <div class="empty-state">
        <div class="icon">&#10024;</div>
        <div class="title">暂无免票白名单</div>
        <div style="margin-bottom: 16px;">点击右上角「添加白名单」，选择会员与可免门票的赛事类型</div>
      </div>`;
    return;
  }

  const rows = list.map(e => {
    const st = whitelistStatusOf(e);
    const dur = `${e.startDate || '不限'} ～ ${e.endDate || '长期有效'}`;
    const who = `${escapeHtml(e.playerName || e.memberId)}${e.phone ? '（' + escapeHtml(e.phone) + '）' : ''}`;
    return `
      <tr>
        <td><span class="badge ${st.cls}">${st.text}</span></td>
        <td><strong>${escapeHtml(e.name || '白名单')}</strong></td>
        <td>${who}<div style="font-size:11px;color:var(--color-text-dim);">${escapeHtml(e.memberSource === 'server' ? '线上用户' : '本地会员')} · ${escapeHtml(e.memberId || '')}</div></td>
        <td style="font-size:12px;">${escapeHtml(wlTypesText(e))}</td>
        <td>${dur}</td>
        <td style="color:var(--color-text-dim);">${escapeHtml(e.note || '')}</td>
        <td class="ta-right">
          ${canEditWl
            ? `<button class="btn btn-sm" onclick="showWhitelistModal('${e.id}')">&#9998; 编辑</button>
               <button class="btn btn-sm btn-danger" onclick="removeWhitelistEntry('${e.id}')">&#128465; 删除</button>`
            : '<span style="color:var(--color-text-dim);font-size:12px;">—</span>'}
        </td>
      </tr>`;
  }).join('');

  mainBody.innerHTML = intro + `
    <div class="control-panel" style="padding: 0 20px;">
      <div class="table-scroll">
        <table class="data-table">
          <thead><tr><th>状态</th><th>白名单名称/原因</th><th>玩家</th><th>免票赛事</th><th>生效 ～ 到期</th><th>备注</th><th class="ta-right">操作</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    </div>`;
}

function showWhitelistModal(entryId) {
  if (!isSuperAdminMe()) { showToast('仅超级管理员可设置白名单', 'warning'); return; }
  const entry = entryId ? (Store.getWhitelist().find(e => e.id === entryId) || null) : null;
  const preselectRaw = entry ? (entry.memberSource === 'server' ? 'srv_' + entry.memberId : entry.memberId) : '';
  const members = Store.getMembers().filter(m => !m.disabled);
  const memberOptions = '<option value="">选择会员（支持搜索本地会员 / 线上用户）…</option>' +
    members.map(m => `<option value="${m.id}"${preselectRaw && preselectRaw === m.id ? ' selected' : ''}>${escapeHtml(m.name)}（${escapeHtml(m.phone || '无电话')} · 门票 ${m.tickets || 0}）</option>`).join('');
  const presets = WHITELIST_REASON_PRESETS.map(r => `<option value="${escapeHtml(r)}">${escapeHtml(r)}</option>`).join('');

  showModal({
    title: entry ? '编辑白名单' : '添加免票白名单',
    body: `
      <div class="form-group">
        <label class="form-label">白名单名称 / 免票原因</label>
        <input class="input" id="wl_name" list="wl_reason_presets" placeholder="如：周赛冠军、月赛冠军、自定义头衔" value="${entry ? escapeHtml(entry.name || '') : '周赛冠军'}">
        <datalist id="wl_reason_presets">${presets}</datalist>
        <div class="bulk-hint" style="margin-top: 6px;">报名时将以此写明免票原因（例：周赛冠军、月赛冠军），可自由输入其他名称</div>
      </div>
      <div class="form-group">
        <label class="form-label">免票赛事类型（可多选）</label>
        ${wlTypeRowsHtml(entry)}
      </div>
      <div class="form-group">
        <label class="form-label">选择会员</label>
        <input class="input" id="wl_search" placeholder="输入关键词快速定位（名称 / 编号 / 手机号）">
        <select id="wl_member" style="margin-top:6px;">${memberOptions}</select>
      </div>
      <div class="form-row">
        <div class="form-group">
          <label class="form-label">生效日期</label>
          <input class="input" type="date" id="wl_start" value="${entry && entry.startDate ? String(entry.startDate).slice(0, 10) : wlDateStr(new Date())}">
        </div>
        <div class="form-group">
          <label class="form-label">到期日期（留空 = 长期有效）</label>
          <input class="input" type="date" id="wl_end" value="${entry && entry.endDate ? String(entry.endDate).slice(0, 10) : ''}">
        </div>
      </div>
      <div class="form-group">
        <label class="form-label">备注</label>
        <input class="input" id="wl_note" placeholder="选填：如「2026/9/3 周赛夺冠」" value="${entry ? escapeHtml(entry.note || '') : ''}">
      </div>
      <div class="bulk-hint" style="margin-top: 6px;">规则：仅豁免所选赛事类型的<b>报名门票</b>；冠军赛 / 月赛 / 邀请赛不能豁免，Rebuy / 附加买入仍按赛事配置正常扣门票。</div>
    `,
    footer: `
      <button class="btn" onclick="closeModal()">取消</button>
      <button class="btn btn-primary" onclick="saveWhitelistFromForm()">${entry ? '保存修改' : '确认添加'}</button>
    `,
  });
  window.__wlEditingId = entry ? entry.id : null;
  // 异步追加线上注册用户选项；追加后恢复编辑态的选择
  appendServerUsersToSelect('wl_member', u => `${u.nickname}（线上 · #${String(u.memberNo || 0).padStart(7, '0')} · ${u.phone || ''} · 门票 ${u.tickets || 0}）`);
  setTimeout(() => {
    const sel = document.getElementById('wl_member');
    if (sel && preselectRaw && [...sel.options].some(o => o.value === preselectRaw)) sel.value = preselectRaw;
  }, 120);
  enableSelectSearch('wl_member', 'wl_search');
}

function saveWhitelistFromForm() {
  if (!isSuperAdminMe()) { showToast('仅超级管理员可设置白名单', 'warning'); return; }
  const raw = document.getElementById('wl_member').value;
  if (!raw) { showToast('请选择会员', 'error'); return; }
  const name = (document.getElementById('wl_name').value || '').trim();
  if (!name) { showToast('请填写白名单名称（如 周赛冠军 / 月赛冠军）', 'error'); return; }
  const memberSource = raw.startsWith('srv_') ? 'server' : 'local';
  const memberId = memberSource === 'server' ? raw.slice(4) : raw;
  let playerName = '';
  let phone = '';
  if (memberSource === 'server') {
    const u = (window.__serverUsers || []).find(x => x.id === memberId);
    if (!u) { showToast('线上用户数据未加载，请稍后重试', 'error'); return; }
    playerName = u.nickname || memberId;
    phone = u.phone || '';
  } else {
    const m = Store.getMember(memberId);
    if (!m) { showToast('会员不存在', 'error'); return; }
    playerName = m.name;
    phone = m.phone || '';
  }
  const editingId = window.__wlEditingId || null;
  const startDate = (document.getElementById('wl_start').value || '').slice(0, 10);
  const endDate = (document.getElementById('wl_end').value || '').slice(0, 10);
  const note = (document.getElementById('wl_note').value || '').trim();
  const types = Array.from(document.querySelectorAll('input[name="wl_type"]:checked')).map(el => el.value);
  if (endDate && startDate && endDate < startDate) {
    showToast('到期日期不能早于生效日期', 'error'); return;
  }
  if (!types.length) {
    showToast('请至少选择一种免票赛事类型', 'error'); return;
  }

  const list = Store.getWhitelist();
  const dup = list.some(e => e.id !== editingId && e.memberId === memberId && e.name === name);
  if (dup) { showToast(`「${playerName}」已在白名单「${name}」中`, 'error'); return; }

  const base = { name, memberId, memberSource, playerName, phone, startDate, endDate, note, types };
  if (editingId) {
    const idx = list.findIndex(e => e.id === editingId);
    if (idx === -1) { showToast('白名单记录不存在', 'error'); return; }
    list[idx] = { ...list[idx], ...base };
  } else {
    list.push({ id: 'wl_' + Date.now().toString(36), ...base, createdAt: new Date().toISOString() });
  }
  Store.saveWhitelist(list);
  syncWhitelistToServer();
  logLocalOp(editingId ? 'whitelist_edit' : 'whitelist_add', `${editingId ? '编辑' : '新增'}免票白名单「${name}」→ ${playerName}（${types.join('/')} · 生效 ${startDate || '不限'} ～ ${endDate || '长期'}）`, playerName);
  closeModal();
  showToast(`已加入免票白名单：${playerName}（${name}）按所选赛事类型免门票`, 'success');
  navigateTo('whitelist');
}

function removeWhitelistEntry(id) {
  if (!isSuperAdminMe()) { showToast('仅超级管理员可设置白名单', 'warning'); return; }
  const list = Store.getWhitelist();
  const e = list.find(x => x.id === id);
  if (!e) return;
  if (!window.confirm(`确定移除「${e.playerName || e.memberId}」的「${e.name || '白名单'}」免票资格吗？移除后报名将恢复按门票扣费。`)) return;
  Store.saveWhitelist(list.filter(x => x.id !== id));
  syncWhitelistToServer();
  logLocalOp('whitelist_delete', `移除免票白名单「${e.name || '白名单'}」→ ${e.playerName || e.memberId}`, e.playerName || e.memberId);
  showToast('已移除免票白名单', 'success');
  navigateTo('whitelist');
}

// 白名单本地为权威端；服务器仅作镜像，供线上选手自助报名时校验免票。服务器未连接时本地仍生效。
let __whitelistPending = false; // 本机改动尚未推送到服务器（推送失败时置位，避免被远端旧数据覆盖）
async function syncWhitelistToServer() {
  try {
    await adminApi('/api/admin/whitelist-sync', {
      method: 'POST',
      body: JSON.stringify({ whitelist: Store.getWhitelist(), clientId: ADMIN_CLIENT_ID }),
    });
    __whitelistPending = false;
  } catch (e) {
    __whitelistPending = true;
    console.warn('[白名单] 服务器未连接，线上选手免票将在服务器恢复后随下次同步生效；本地会员免票不受影响', e && e.message);
  }
}

// 其它端（含手机小程序）修改白名单后会广播 whitelist_updated → 拉取服务器版本覆盖本地，保证多端一致。
// 若本机存在尚未推送成功的改动，则优先把自己的版本推上去（本地为权威端），避免把本地改动冲掉。
async function pullWhitelistFromServer() {
  if (__whitelistPending) { syncWhitelistToServer(); return; }
  try {
    const d = await adminApi('/api/admin/whitelist');
    Store.saveWhitelist(Array.isArray(d.whitelist) ? d.whitelist : []);
    if (currentPage === 'whitelist') navigateTo('whitelist');
  } catch (e) { /* 离线忽略，本地白名单继续生效 */ }
}

// 会员报名 =======
function showSignupModal() {
  const t = Store.getActiveTournament();
  if (!t) return;
  if (t.status === 'finished') {
    showToast('比赛已结束，无法报名', 'error');
    return;
  }
  if (t.status !== 'pending' && t.status !== 'running') {
    showToast('当前状态无法报名', 'error');
    return;
  }
  if (t.status === 'running') {
    const lateCheck = typeof Store.canSignup === 'function' ? Store.canSignup(t) : { ok: true };
    if (lateCheck.error) {
      showToast('当前无法报名：' + lateCheck.error, 'error');
      return;
    }
  }

  const members = Store.getMembers();
  const needTickets = entryTicketsOf(t);
  const isChampion = t.type === 'champion';
  const isInvite = t.type === 'invitational';
  const paySummary = isInvite ? '需邀请函' : (isChampion ? `需 ${needTickets} 张门票 + 1 张冠军卡` : `需门票 ${needTickets} 张`);
  const memberOptions = members.length > 0 ? members.map(m =>
    `<option value="${m.id}">${escapeHtml(m.name)}（${escapeHtml(m.phone || '无电话')}·余额 ¥${m.balance || 0}/门票 ${m.tickets || 0}${isInvite ? '/邀请函 ' + ((m.invitations || []).filter(x => !x.used).length) : ''}）</option>`
  ).join('') : '<option value="">暂无会员，请先添加</option>';

  showModal({
    title: '会员报名',
    body: `
      <div class="form-group">
        <label class="form-label">搜索用户（名称 / 编号 / 手机号）</label>
        <input class="input" id="sp_search" placeholder="输入关键词快速定位会员或线上用户">
      </div>
      <div class="form-group">
        <label class="form-label">选择会员（报名后自动入座，无需手动添加选手）</label>
        <select id="sp_member">${memberOptions}</select>
      </div>
      <div class="form-group">
        <div class="bulk-hint">比赛: ${escapeHtml(t.name)} | ${paySummary} | 每桌 ${t.tableSize || MAX_TABLE_SIZE_DEFAULT} 人</div>
      </div>
      <div class="form-row">
        <div class="form-group">
          <label class="form-label">支付方式: <strong id="sp_payLabel">${isInvite ? '邀请函验证' : (isChampion ? '门票 + 冠军卡' : '门票支付（' + needTickets + ' 张）')}</strong></label>
        </div>
      </div>
      <div class="bulk-hint" id="signupHint"></div>
    `,
    footer: `
      <button class="btn" onclick="closeModal()">取消</button>
      <button class="btn btn-primary" onclick="signupFromForm('${t.id}')">确认报名</button>
    `,
  });

  // 异步追加线上注册用户（带编号/手机号便于搜索）
  appendServerUsersToSelect('sp_member', u => `${u.nickname}（#${String(u.memberNo || 0).padStart(7, '0')}·${u.phone || ''}·线上·余额 ¥${u.balance || 0}/门票 ${u.tickets || 0}）`);
  enableSelectSearch('sp_member', 'sp_search');

  // 会员选择时实时显示门票是否足够
  const memberSelect = document.getElementById('sp_member');
  const hintEl = document.getElementById('signupHint');
  const payLabelEl = document.getElementById('sp_payLabel');
  const payLabelDefault = () => { if (payLabelEl) payLabelEl.textContent = isInvite ? '邀请函验证' : (isChampion ? `门票（${needTickets} 张）+ 冠军卡（1 张）` : `门票支付（${needTickets} 张）`); };
  const updateHint = () => {
    const raw = memberSelect.value;
    const wlFor = (mid) => (typeof Store.activeWhitelistReason === 'function') ? Store.activeWhitelistReason(mid, t) : null;
    // 统一扣费校验：邀请赛=邀请函；冠军赛=门票+冠军卡；其余=白名单豁免或门票
    const judge = ({ tickets = 0, championCards = 0, invitations = [] } = {}) => {
      if (isInvite) {
        const inv = (invitations || []).find(x => x && !x.used && String(x.tid) === String(t.id));
        if (inv) { payLabelEl.textContent = `邀请函（${inv.code}）`; hintEl.innerHTML = `✅ 已持有本场邀请函（邀请码 <code>${escapeHtml(inv.code)}</code>），报名将自动作废该邀请函`; return; }
        payLabelEl.textContent = '邀请函验证';
        hintEl.innerHTML = '❌ 未持有本场邀请函：请先在「会员管理 → 发邀请函」向该选手发放本场邀请函';
        return;
      }
      if (isChampion) {
        const miss = [];
        if ((championCards || 0) < 1) miss.push('冠军卡不足');
        if ((tickets || 0) < needTickets) miss.push(`门票不足（需 ${needTickets} 张）`);
        if (!miss.length) {
          payLabelEl.textContent = `门票（${needTickets} 张）+ 冠军卡（1 张）`;
          hintEl.innerHTML = `✅ 门票与冠军卡均充足（门票 ${tickets} 张 · 冠军卡 ${championCards} 张）`;
        } else {
          payLabelEl.textContent = `门票（${needTickets} 张）+ 冠军卡（1 张）`;
          hintEl.innerHTML = `❌ ${miss.join('、')}：当前门票 ${tickets} 张 / 冠军卡 ${championCards} 张`;
        }
        return;
      }
      const wl = wlFor(midCache);
      if (wl) { payLabelEl.textContent = '白名单免门票（' + wl + '）'; hintEl.innerHTML = `✅ 白名单（${escapeHtml(wl)}）：报名免门票，无需门票，直接确认即可`; return; }
      payLabelDefault();
      hintEl.textContent = tickets >= needTickets
        ? `✅ 门票充足（${tickets} 张），报名后剩余 ${tickets - needTickets} 张`
        : `❌ 门票不足：需 ${needTickets} 张，当前 ${tickets} 张，请先在门店用余额兑换门票或由管理员发放门票`;
    };
    let midCache = '';
    if (raw.startsWith('srv_')) {
      const u = (window.__serverUsers || []).find(x => x.id === raw.slice(4));
      if (!u) { hintEl.textContent = ''; payLabelDefault(); return; }
      midCache = u.id;
      judge({ tickets: u.tickets || 0, championCards: u.championCards || 0, invitations: u.invitations || [] });
      return;
    }
    const m = Store.getMember(raw);
    if (!m) { hintEl.textContent = ''; payLabelDefault(); return; }
    midCache = m.id;
    judge({ tickets: m.tickets || 0, championCards: m.championCards || 0, invitations: m.invitations || [] });
  };
  memberSelect.addEventListener('change', updateHint);
  updateHint();
}

function signupFromForm(tid) {
  const raw = document.getElementById('sp_member').value;
  if (!raw) {
    showToast('请先添加会员', 'error');
    return;
  }

  // 线上注册用户：走服务器 API
  if (raw.startsWith('srv_')) {
    adminApi('/api/admin/signup', { method: 'POST', body: JSON.stringify({ userId: raw.slice(4), tournamentId: tid }) })
      .then(result => {
        closeModal();
        showToast(`报名成功：${result.player.name} → 第${result.player.tableNo}桌 ${result.player.seatNo}号`, 'success');
        renderPlayerManagement(document.getElementById('headerActions'), document.getElementById('mainBody'));
      })
      .catch(e => showToast(e.message, 'error'));
    return;
  }

  const result = Store.signupPlayer(tid, { memberId: raw });
  if (result.error) {
    showToast(result.error, 'error');
    return;
  }
  Store.broadcastUpdate(tid);
  Store.broadcastMembers();
  closeModal();
  const wlNote = result.player && result.player.freeReason ? `（白名单免门票 · ${result.player.freeReason}）` : '';
  showToast(`报名成功：${result.player.name}${wlNote} → 第${result.player.tableNo}桌 ${result.player.seatNo}号`, 'success');
  renderPlayerManagement(document.getElementById('headerActions'), document.getElementById('mainBody'));
}

// 换桌 / 并桌 =======
function showMovePlayerModal(tid, pid) {
  if (guardFinished(tid)) return;
  const t = Store.getTournament(tid);
  const player = (t.players || []).find(p => p.id === pid);
  if (!player) return;
  const size = t.tableSize || MAX_TABLE_SIZE_DEFAULT;

  const layout = Store.getTableLayout(tid);
  const tableOptions = [];
  for (let tn = 1; tn <= Math.max(1, ...layout.map(x => x.tableNo)) + 1; tn++) {
    tableOptions.push(`<option value="${tn}">第${tn}桌</option>`);
  }
  const seatOptions = [];
  for (let sn = 1; sn <= size; sn++) {
    seatOptions.push(`<option value="${sn}">${sn}号座位</option>`);
  }

  showModal({
    title: `换桌 - ${player.name}`,
    body: `
      <div class="form-row">
        <div class="form-group">
          <label class="form-label">目标桌号</label>
          <select id="mv_table">${tableOptions.join('')}</select>
        </div>
        <div class="form-group">
          <label class="form-label">目标座位 (1-${size})</label>
          <select id="mv_seat">${seatOptions.join('')}</select>
        </div>
      </div>
      <div class="bulk-hint">当前: 第${player.tableNo}桌 ${player.seatNo}号座位。手动换桌用于裁判调配，自动并桌请使用「重新并桌」按钮。</div>
    `,
    footer: `
      <button class="btn" onclick="closeModal()">取消</button>
      <button class="btn btn-primary" onclick="movePlayerAction('${tid}', '${pid}')">确认换桌</button>
    `,
  });
}

function movePlayerAction(tid, pid) {
  if (guardFinished(tid)) return;
  const tableNo = parseInt(document.getElementById('mv_table').value);
  const seatNo = parseInt(document.getElementById('mv_seat').value);
  const result = Store.movePlayer(tid, pid, tableNo, seatNo);
  if (result && result.error) {
    showToast(result.error, 'error');
    return;
  }
  Store.broadcastUpdate(tid);
  closeModal();
  showToast('换桌成功', 'success');
  renderPlayerManagement(document.getElementById('headerActions'), document.getElementById('mainBody'));
}

function rebalanceTablesAction(tid) {
  if (guardFinished(tid)) return;
  const t = Store.getTournament(tid);
  const alive = (t.players || []).filter(p => p.status !== 'eliminated');
  const tables = Math.ceil(alive.length / (t.tableSize || MAX_TABLE_SIZE_DEFAULT));
  showConfirmModal('重新并桌', `将把 ${alive.length} 名剩余选手随机重排到 ${Math.max(1, tables)} 桌（每桌 ${t.tableSize || MAX_TABLE_SIZE_DEFAULT} 人），确定继续吗？`, () => {
    Store.rebalanceTables(tid);
    Store.broadcastUpdate(tid);
    showToast('并桌完成', 'success');
    renderPlayerManagement(document.getElementById('headerActions'), document.getElementById('mainBody'));
  });
}

function showEditPlayerModal(tid, pid) {
  if (guardFinished(tid)) return;
  const t = Store.getTournament(tid);
  const player = (t.players || []).find(p => p.id === pid);
  if (!player) return;

  showModal({
    title: '编辑选手',
    body: `
      <div class="form-row">
        <div class="form-group">
          <label class="form-label">昵称</label>
          <input class="input" id="ep_name" value="${escapeAttr(player.name)}">
        </div>
        <div class="form-group" style="max-width: 110px;">
          <label class="form-label">桌号</label>
          <input class="input" type="number" id="ep_table" value="${player.tableNo || 1}" min="1">
        </div>
        <div class="form-group" style="max-width: 110px;">
          <label class="form-label">座位号</label>
          <input class="input" type="number" id="ep_seat" value="${player.seatNo || 1}" min="1" max="${t.tableSize || MAX_TABLE_SIZE_DEFAULT}">
        </div>
      </div>
      <div class="form-row">
        <div class="form-group">
          <label class="form-label">电话</label>
          <input class="input" id="ep_phone" value="${escapeAttr(player.phone || '')}">
        </div>
        <div class="form-group">
          <label class="form-label">筹码</label>
          <input class="input" type="number" id="ep_stack" value="${player.stack}">
        </div>
      </div>
    `,
    footer: `
      <button class="btn" onclick="closeModal()">取消</button>
      <button class="btn btn-primary" onclick="updatePlayerFromForm('${tid}', '${pid}')">保存</button>
    `,
  });
}

function updatePlayerFromForm(tid, pid) {
  if (guardFinished(tid)) return;
  const name = document.getElementById('ep_name').value.trim();
  if (!name) {
    showToast('请输入昵称', 'error');
    return;
  }
  const tableNo = parseInt(document.getElementById('ep_table').value) || 1;
  const seatNo = parseInt(document.getElementById('ep_seat').value) || 1;
  const result = Store.movePlayer(tid, pid, tableNo, seatNo);
  if (result && result.error) {
    showToast(result.error, 'error');
    return;
  }
  Store.updatePlayer(tid, pid, {
    name,
    phone: document.getElementById('ep_phone').value.trim(),
    stack: parseInt(document.getElementById('ep_stack').value) || 0,
  });
  Store.broadcastUpdate(tid);
  closeModal();
  showToast('选手信息已更新', 'success');
  renderPlayerManagement(document.getElementById('headerActions'), document.getElementById('mainBody'));
}

function showEditStackModal(tid, pid) {
  if (guardFinished(tid)) return;
  const t = Store.getTournament(tid);
  const player = (t.players || []).find(p => p.id === pid);
  if (!player) return;

  showModal({
    title: '修改筹码',
    body: `
      <div class="form-group">
        <label class="form-label">选手: ${escapeHtml(player.name)}</label>
        <label class="form-label">当前筹码: ${player.stack.toLocaleString()}</label>
        <input class="input" type="number" id="es_stack" value="${player.stack}" style="font-size: 18px; margin-top: 8px;">
      </div>
    `,
    footer: `
      <button class="btn" onclick="closeModal()">取消</button>
      <button class="btn btn-primary" onclick="updateStackFromForm('${tid}', '${pid}')">保存</button>
    `,
  });
}

function updateStackFromForm(tid, pid) {
  if (guardFinished(tid)) return;
  const stack = parseInt(document.getElementById('es_stack').value) || 0;
  Store.updatePlayerStack(tid, pid, stack);
  Store.broadcastUpdate(tid);
  closeModal();
  showToast('筹码已更新', 'success');
  renderPlayerManagement(document.getElementById('headerActions'), document.getElementById('mainBody'));
}

function eliminatePlayerAction(tid, pid) {
  if (guardFinished(tid)) return;
  Store.eliminatePlayer(tid, pid);
  Store.broadcastUpdate(tid);
  renderPlayerManagement(document.getElementById('headerActions'), document.getElementById('mainBody'));
}

function revivePlayerAction(tid, pid) {
  if (guardFinished(tid)) return;
  Store.revivePlayer(tid, pid);
  Store.broadcastUpdate(tid);
  renderPlayerManagement(document.getElementById('headerActions'), document.getElementById('mainBody'));
}

// 赏金猎人击杀标记 =======

// 打开击杀标记弹窗：killerId（默认当前选手）击杀谁
function showKillMarkModal(tid, killerId) {
  const t = Store.getTournament(tid);
  if (!t) return;
  const killCounts = Store.getKillCounts(tid);
  const killer = (t.players || []).find(p => p.id === killerId) || {};
  // 可选被击杀者：在赛选手（非自己、非已淘汰）
  const candidates = (t.players || []).filter(p =>
    p.id !== killerId && p.status !== 'eliminated'
  ).sort((a, b) => (a.tableNo - b.tableNo) || (a.seatNo - b.seatNo));
  // 该击杀者的历史击杀（可撤销）
  const myKills = (t.kills || []).filter(k => k && k.killerId === killerId);

  let body = `
    <div style="font-size:13px;color:var(--color-text-dim);margin-bottom:12px;">
      &#128128; 击杀者：<strong style="color:var(--color-text);">${escapeHtml(killer.name || '未知')}</strong>
      （已击杀 <span style="color:var(--color-red);font-weight:700;">${killCounts[killerId] || 0}</span> 名）<br>
      标记后：被击杀选手从本场<strong>淘汰</strong>（右下角红 X），击杀者在本场<strong>击杀数 +1</strong>，大屏实时同步。<br>
      被击杀者 Rebuy 复活 / 复活回到赛场后，可被再次击杀并继续累计击杀数。
    </div>
    <div class="form-group">
      <label class="form-label">选择被击杀的选手</label>
      <select id="killVictimSelect" class="input">
        ${candidates.length === 0
          ? '<option value="">（暂无其他在赛选手可标记）</option>'
          : candidates.map(p => `<option value="${p.id}">${escapeHtml(p.name)}（第${p.tableNo}桌 ${p.seatNo}号 · 筹码 ${(p.stack||0).toLocaleString()}）</option>`).join('')}
      </select>
    </div>
    ${myKills.length ? `
    <div style="margin-top:10px;font-size:13px;">
      <div style="color:var(--color-text-dim);margin-bottom:6px;">已标记的击杀（可撤销）：</div>
      ${myKills.map(k => {
        const v = (t.players || []).find(p => p.id === k.victimId);
        return `<div style="display:flex;justify-content:space-between;align-items:center;padding:6px 8px;border-bottom:1px solid var(--color-border);font-size:13px;">
          <span>${escapeHtml((v && v.name) || '未知选手')}</span>
          <button class="btn btn-xs btn-danger" onclick="undoKillAction('${tid}','${k.id}')">撤销</button>
        </div>`;
      }).join('')}
    </div>` : '<div style="font-size:12px;color:var(--color-text-dim);margin-top:8px;">尚未标记任何击杀</div>'}
  `;
  const footer = candidates.length
    ? `
    <button class="btn" onclick="closeModal()">取消</button>
    <button class="btn btn-primary" onclick="confirmKillAction('${tid}','${killerId}')">确认击杀</button>
  `
    : '<button class="btn" onclick="closeModal()">关闭</button>';
  showModal({ title: '&#128128; 标记击杀（赏金猎人）', body, footer });
}

// 确认击杀：淘汰 victim + 记录 kill
function confirmKillAction(tid, killerId) {
  const sel = document.getElementById('killVictimSelect');
  const victimId = sel ? sel.value : '';
  if (!victimId) { showToast('请选择被击杀的选手', 'error'); return; }
  const victim = Store.getTournament(tid).players.find(p => p.id === victimId);
  if (!victim) return;
  // 先记录击杀（含校验），再淘汰
  const r = Store.addKill(tid, killerId, victimId);
  if (r && r.error) { showToast(r.error, 'error'); return; }
  logLocalOp('mark_kill', `标记击杀：${killer.name} 击杀 ${victim.name}（比赛「${Store.getTournament(tid).name || ''}」）`, victim.name);
  Store.eliminatePlayer(tid, victimId);
  Store.broadcastUpdate(tid);
  closeModal();
  showToast(`击杀成功：${victim.name} 被标记淘汰`, 'success');
  renderPlayerManagement(document.getElementById('headerActions'), document.getElementById('mainBody'));
}

// 撤销击杀（不复活被击杀者，仅移除击杀计数；如需复活请用「复活」操作）
function undoKillAction(tid, killId) {
  const kt0 = Store.getTournament(tid);
  const k0 = kt0 && (kt0.kills || []).find(x => x.id === killId);
  const vName = k0 ? ((kt0.players || []).find(p => p.id === k0.victimId) || {}).name : '';
  Store.removeKill(tid, killId);
  logLocalOp('undo_kill', `撤销击杀标记：${vName || '未知选手'}（比赛「${(kt0 && kt0.name) || ''}」）`, vName);
  Store.broadcastUpdate(tid);
  closeModal();
  showToast('已撤销该击杀标记', 'success');
  renderPlayerManagement(document.getElementById('headerActions'), document.getElementById('mainBody'));
}

// 判断是否为线上注册用户（服务器账号体系，memberId 以 u_ 开头）
function isOnlineMember(memberId) {
  return !!memberId && String(memberId).startsWith('u_');
}

// 选手管理：点击昵称查看该选手档案（线上账号 → 全量选手档案；本地会员 → 本地战绩；手动添加 → 明确提示）
async function openPlayerRosterProfile(tid, pid) {
  const t = Store.getTournament(tid);
  const p = t && (t.players || []).find(x => x.id === pid);
  if (!p) return;
  const mid = String(p.memberId || '');
  const phone = String(p.phone || '').trim();
  if (!mid && !phone) { showToast('该选手为手动添加、未关联账号，暂无选手档案（可在「会员管理」为其建档）', 'warning'); return; }
  // 本地会员：浏览器（localFlow）即权威数据源，直接看本地战绩
  if (mid && !isOnlineMember(mid) && typeof Store.getMember === 'function' && Store.getMember(mid)) {
    showLocalMemberStats(mid); return;
  }
  // 线上账号：以 memberId 为权威键；若该账号已被重建 / 迁移（旧 id 已不存在），回退按手机号找回
  const keys = [];
  if (isOnlineMember(mid)) keys.push(mid);
  if (phone) keys.push(phone);
  if (!keys.length) { showToast('未找到该选手的档案（账号可能已删除）', 'warning'); return; }
  const resolvedId = await showAdminPlayerProfile(keys[0], keys.slice(1));
  // 自愈：memberId 失效但已按手机号找回 → 回写正确 memberId，避免后续结算 / 报名 / 操作认不到人。
  // 已结束的比赛不再改动名单（避免影响已归档的结算快照）。
  if (resolvedId && isOnlineMember(mid) && resolvedId !== mid && t.status !== 'finished') {
    try {
      Store.updatePlayer(tid, pid, { memberId: resolvedId });
      Store.broadcastUpdate(tid);
      showToast('已自动修复该选手的账号关联', 'success');
    } catch (e) { /* 自愈失败不影响档案查看 */ }
  }
}

function rebuyPlayerAction(tid, pid) {
  if (guardFinished(tid)) return;
  const t = Store.getTournament(tid);
  const player = t ? (t.players || []).find(p => p.id === pid) : null;
  if (!player) return;

  const rbCheck = Store.canRebuy(t, player);
  if (rbCheck.error) { showToast(rbCheck.error, 'error'); return; }

  // 线上注册用户：走服务器 API（自动扣减账号余额）
  if (isOnlineMember(player.memberId)) {
    adminApi('/api/admin/rebuy', { method: 'POST', body: JSON.stringify({ userId: player.memberId, tournamentId: tid }) })
      .then(() => {
        showToast('重买入成功，已扣减账号余额', 'success');
        renderPlayerManagement(document.getElementById('headerActions'), document.getElementById('mainBody'));
      })
      .catch(e => showToast(e.message, 'error'));
    return;
  }

  const result = Store.playerRebuy(tid, pid);
  if (!result) {
    showToast('当前级别已超过重买入阶段', 'error');
    return;
  }
  if (result.error) {
    showToast(result.error, 'error');
    return;
  }
  Store.broadcastUpdate(tid);
  Store.broadcastMembers();
  showToast('重买入成功', 'success');
  renderPlayerManagement(document.getElementById('headerActions'), document.getElementById('mainBody'));
}

function addonPlayerAction(tid, pid) {
  if (guardFinished(tid)) return;
  const t = Store.getTournament(tid);
  const player = t ? (t.players || []).find(p => p.id === pid) : null;
  if (!player) return;

  // 统一 Addon 规则预校验（开启 / 在赛 / 截止级别内 / 次数上限内）
  const check = Store.canAddon(t, player);
  if (check.error) {
    showToast(check.error, 'error');
    return;
  }

  // 线上注册用户：走服务器 API（自动扣减账号余额）
  if (isOnlineMember(player.memberId)) {
    adminApi('/api/admin/addon', { method: 'POST', body: JSON.stringify({ userId: player.memberId, tournamentId: tid }) })
      .then(() => {
        showToast('附加买入成功，已扣减账号余额', 'success');
        renderPlayerManagement(document.getElementById('headerActions'), document.getElementById('mainBody'));
      })
      .catch(e => showToast(e.message, 'error'));
    return;
  }

  const result = Store.playerAddon(tid, pid);
  if (!result) {
    showToast('当前比赛未启用附加买入', 'error');
    return;
  }
  if (result.error) {
    showToast(result.error, 'error');
    return;
  }
  Store.broadcastUpdate(tid);
  Store.broadcastMembers();
  showToast('附加买入成功', 'success');
  renderPlayerManagement(document.getElementById('headerActions'), document.getElementById('mainBody'));
}

function confirmWithdrawPlayer(tid, pid) {
  if (guardFinished(tid)) return;
  const t = Store.getTournament(tid);
  const player = (t.players || []).find(p => p.id === pid);
  if (!player) return;

  // 统一退赛规则校验（已开始 / 已结束 / 被淘汰 / 距开赛不足30分钟均禁止退赛）
  const check = Store.canWithdraw(t, player);
  if (check.error) {
    showToast(check.error, 'error');
    return;
  }

  // 判断是否涉及退款
  const needTickets = entryTicketsOf(t);
  let refundText = '';
  if (isOnlineMember(player.memberId)) {
    refundText = '该选手为线上注册用户，退赛将按原支付方式自动退款至其账号（门票报名退门票，余额报名退余额）。';
  } else if (player.memberId && player.paymentMethod === 'balance') {
    refundText = `该选手为余额报名（旧规则），退赛将退回 ¥${t.buyIn} 至会员余额。`;
  } else if (player.memberId && player.paymentMethod === 'ticket') {
    refundText = `该选手为门票报名，退赛将返还 ${needTickets} 张门票。`;
  } else {
    refundText = '该选手为手动添加（现金入座），不涉及余额/门票退款。';
  }

  showConfirmModal('退赛', `确定要移除选手「${player.name}」吗？\n\n${refundText}`, () => {
    // 线上注册用户：走服务器 API（自动退款）
    if (isOnlineMember(player.memberId)) {
      adminApi('/api/admin/withdraw', { method: 'POST', body: JSON.stringify({ userId: player.memberId, tournamentId: tid }) })
        .then(() => {
          showToast('退赛成功，已退款至账号', 'success');
          renderPlayerManagement(document.getElementById('headerActions'), document.getElementById('mainBody'));
        })
        .catch(e => showToast(e.message, 'error'));
      return;
    }
    const result = Store.withdrawPlayer(tid, pid);
    if (result.error) {
      showToast(result.error, 'error');
      return;
    }
    Store.broadcastUpdate(tid);
    Store.broadcastMembers();
    showToast(result.refunded ? '退赛成功，已退款' : '选手已移除', 'success');
    logLocalOp('admin_withdraw', `代退赛：${player.name}${result.refunded ? '（已退款）' : ''}（比赛「${t.name || ''}」）`, player.name);
    renderPlayerManagement(document.getElementById('headerActions'), document.getElementById('mainBody'));
  });
}

function showBulkAddModal() {
  const t = Store.getActiveTournament();
  if (!t) return;
  if (guardFinished(t.id)) return;

  showModal({
    title: '批量导入选手',
    body: `
      <div class="form-group">
        <label class="form-label">每行输入一位选手昵称</label>
        <textarea class="bulk-import-area" id="bp_names" placeholder="张三&#10;李四&#10;王五&#10;赵六"></textarea>
        <div class="bulk-hint">支持每行一个姓名，自动分配桌位（每桌 ${t.tableSize || MAX_TABLE_SIZE_DEFAULT} 人）和起始筹码 (${t.startingStack.toLocaleString()})。批量导入为手动添加（现金入座，不扣余额/门票）。</div>
      </div>
    `,
    footer: `
      <button class="btn" onclick="closeModal()">取消</button>
      <button class="btn btn-primary" onclick="bulkAddPlayers('${t.id}')">批量添加</button>
    `,
  });
}

function bulkAddPlayers(tid) {
  if (guardFinished(tid)) return;
  const text = document.getElementById('bp_names').value;
  const names = text.split('\n').map(n => n.trim()).filter(n => n);
  if (names.length === 0) {
    showToast('请输入至少一名选手', 'error');
    return;
  }
  Store.addPlayers(tid, names);
  Store.broadcastUpdate(tid);
  closeModal();
  showToast(`已添加 ${names.length} 名选手`, 'success');
  renderPlayerManagement(document.getElementById('headerActions'), document.getElementById('mainBody'));
}

// 盲注编辑 =======
function showEditBlindsModal() {
  const t = Store.getActiveTournament();
  if (!t) return;

  let rowsHtml = '';
  for (let i = 0; i < t.blindStructure.length; i++) {
    const lv = t.blindStructure[i];
    rowsHtml += `
      <tr>
        <td><input class="input" type="text" value="${lv.name || 'Level ' + (i+1)}" style="width: 100px;" data-blind-name="${i}"></td>
        <td><input class="input" type="number" value="${lv.sb}" style="width: 90px;" data-blind-sb="${i}"></td>
        <td><input class="input" type="number" value="${lv.bb}" style="width: 90px;" data-blind-bb="${i}"></td>
        <td><input class="input" type="number" value="${lv.ante || 0}" style="width: 90px;" data-blind-ante="${i}"></td>
        <td><button class="btn btn-sm btn-danger" onclick="this.closest('tr').remove()">删除</button></td>
      </tr>`;
  }

  showModal({
    title: '编辑盲注结构',
    body: `
      <div id="blindEditor">
        <table class="data-table">
          <thead><tr><th>级别名称</th><th>小盲</th><th>大盲</th><th>前注</th><th></th></tr></thead>
          <tbody id="blindRows">${rowsHtml}</tbody>
        </table>
      </div>
      <button class="btn btn-sm" style="margin-top: 12px;" onclick="addBlindRow()">+ 添加级别</button>
    `,
    footer: `
      <button class="btn" onclick="closeModal()">取消</button>
      <button class="btn btn-primary" onclick="saveBlinds('${t.id}')">保存</button>
    `,
  });
}

function addBlindRow() {
  const tbody = document.getElementById('blindRows');
  const idx = tbody.children.length;
  const tr = document.createElement('tr');
  tr.innerHTML = `
    <td><input class="input" type="text" value="Level ${idx+1}" style="width: 100px;" data-blind-name="${idx}"></td>
    <td><input class="input" type="number" value="0" style="width: 90px;" data-blind-sb="${idx}"></td>
    <td><input class="input" type="number" value="0" style="width: 90px;" data-blind-bb="${idx}"></td>
    <td><input class="input" type="number" value="0" style="width: 90px;" data-blind-ante="${idx}"></td>
    <td><button class="btn btn-sm btn-danger" onclick="this.closest('tr').remove()">删除</button></td>
  `;
  tbody.appendChild(tr);
}

function saveBlinds(tid) {
  const rows = document.querySelectorAll('#blindRows tr');
  const levels = [];
  for (const row of rows) {
    const name = row.querySelector('[data-blind-name]').value;
    const sb = parseInt(row.querySelector('[data-blind-sb]').value) || 0;
    const bb = parseInt(row.querySelector('[data-blind-bb]').value) || 0;
    const ante = parseInt(row.querySelector('[data-blind-ante]').value) || 0;
    levels.push({ name, sb, bb, ante });
  }
  if (levels.length === 0) {
    showToast('至少需要一个盲注级别', 'error');
    return;
  }
  Store.updateBlindStructure(tid, levels);
  Store.broadcastUpdate(tid);
  closeModal();
  showToast('盲注结构已更新', 'success');
  navigateTo('blinds');
}

// 设置 =======
// ── 自定义 Logo（俱乐部信息卡）：支持图片 dataURL 或 emoji/短文本 ──
let _logoDraft = '';
async function loadClubLogo() {
  try {
    const res = await adminApi('/api/config');
    _logoDraft = (res && res.logo) || '';
  } catch (e) { _logoDraft = ''; }
  renderLogoPreview();
}
function renderLogoPreview() {
  const box = document.getElementById('set_logoPreview');
  if (!box) return;
  const v = _logoDraft || '';
  if (/^data:image\//.test(v)) box.innerHTML = `<img src="${v}" style="width:100%;height:100%;object-fit:cover;">`;
  else box.textContent = v || '🃏';
  const txt = document.getElementById('set_logoText');
  if (txt) txt.value = (v && !/^data:image\//.test(v)) ? v : '';
}
function onLogoTextInput() {
  const el = document.getElementById('set_logoText');
  if (!el) return;
  _logoDraft = String(el.value || '').trim().slice(0, 20);
  renderLogoPreview();
}
function clearClubLogo() { _logoDraft = ''; renderLogoPreview(); }

// 读取图片 → 缩放 → 压缩为 dataURL（≤ maxBytes）
function _compressImageFile(file, maxDim, maxBytes) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('图片格式不支持'));
      img.onload = () => {
        let { width, height } = img;
        const scale = Math.min(1, maxDim / Math.max(width, height));
        width = Math.max(1, Math.round(width * scale));
        height = Math.max(1, Math.round(height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = width; canvas.height = height;
        canvas.getContext('2d').drawImage(img, 0, 0, width, height);
        const tryQualities = [0.92, 0.82, 0.7, 0.58, 0.45];
        let out = canvas.toDataURL('image/jpeg', tryQualities[0]);
        for (let i = 1; i < tryQualities.length && out.length > maxBytes; i++) {
          out = canvas.toDataURL('image/jpeg', tryQualities[i]);
        }
        if (out.length > maxBytes) return reject(new Error('图片过大，请换一张更小的图片'));
        resolve(out);
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}
async function handleLogoFile(input) {
  const file = input.files && input.files[0];
  if (!file) return;
  if (file.size > 5 * 1024 * 1024) { showToast('图片过大，请选择 ≤5MB 的图片', 'error'); input.value = ''; return; }
  try {
    const dataUrl = await _compressImageFile(file, 256, 290 * 1024);
    _logoDraft = dataUrl;
    renderLogoPreview();
    showToast('Logo 已就绪，保存「俱乐部信息」后生效', 'success');
  } catch (e) {
    showToast(e.message || '图片处理失败', 'error');
  }
  input.value = '';
}

async function saveClubInfo() {
  const clubName = (document.getElementById('set_clubName').value || '').trim() || '智竞俱乐部';
  const ticketPrice = Math.max(1, parseInt(document.getElementById('set_ticketPrice').value) || 100);
  const prev = Store.getSettings() || {};
  const merged = Object.assign({}, prev, { clubName, ticketPrice, logo: _logoDraft || '' });
  Store.saveSettings(merged);
  const clubEl = document.getElementById('clubName');
  if (clubEl) clubEl.textContent = clubName;
  try {
    await adminApi('/api/admin/config', { method: 'POST', body: JSON.stringify({ ticketPrice, clubName, logo: _logoDraft || '' }) });
    showToast('俱乐部信息已保存并同步到服务器', 'success');
  } catch (e) {
    showToast('俱乐部信息已保存（本机），但未同步到服务器：' + (e.message || '请检查服务器连接'), 'warning');
  }
}

function playReminderSound(type) {
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    const ctx = new AC();
    const beep = (freq, delay, dur, vol, wave) => {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.connect(g); g.connect(ctx.destination);
      o.type = wave || 'sine'; o.frequency.value = freq;
      const s = ctx.currentTime + delay;
      g.gain.setValueAtTime(vol, s);
      g.gain.exponentialRampToValueAtTime(0.001, s + dur);
      o.start(s); o.stop(s + dur);
    };
    const t = type || 'ding';
    if (t === 'bell') {           // 铃铛：三角波基频 + 泛音，清脆带余韵
      beep(1046, 0, 0.45, 0.20, 'triangle');
      beep(1568, 0.02, 0.50, 0.10, 'triangle');
      beep(2093, 0.04, 0.40, 0.05, 'triangle');
    } else if (t === 'beep') {    // 滴滴：两声短促方波
      beep(1760, 0, 0.08, 0.16, 'square');
      beep(1760, 0.16, 0.09, 0.16, 'square');
    } else if (t === 'chime') {   // 钟声：三音下行
      beep(880, 0, 0.50, 0.18);
      beep(660, 0.16, 0.50, 0.16);
      beep(440, 0.32, 0.70, 0.14);
    } else if (t === 'dingdong') { // 叮咚：门铃双音（低→高）
      beep(784, 0, 0.24, 0.18);
      beep(1046, 0.24, 0.36, 0.18);
    } else if (t === 'alarm') {   // 警报：双音交替，紧迫
      beep(880, 0, 0.12, 0.18, 'square');
      beep(660, 0.14, 0.12, 0.18, 'square');
      beep(880, 0.28, 0.12, 0.18, 'square');
      beep(660, 0.42, 0.14, 0.18, 'square');
    } else if (t === 'marimba') { // 木琴：上行三音，明快
      beep(523, 0, 0.16, 0.16, 'triangle');
      beep(659, 0.14, 0.16, 0.16, 'triangle');
      beep(784, 0.28, 0.24, 0.16, 'triangle');
    } else if (t === 'coo') {     // 布谷：两声哨音（高→低）
      beep(587, 0, 0.12, 0.16, 'sine');
      beep(440, 0.16, 0.20, 0.16, 'sine');
      beep(587, 0.42, 0.12, 0.16, 'sine');
      beep(440, 0.58, 0.20, 0.16, 'sine');
    } else if (t === 'siren') {   // 警笛：锯齿波频率扫频起伏
      sweep(520, 1040, 0.6, 0.16);
    } else {                      // 叮叮叮（默认）：三声急促高频
      beep(988, 0, 0.14, 0.18);
      beep(988, 0.18, 0.14, 0.18);
      beep(988, 0.36, 0.16, 0.18);
    }
  } catch (e) { /* 忽略音频错误 */ }
}
function sweep(startFreq, endFreq, dur, vol) {
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    const ctx = new AC();
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.connect(g); g.connect(ctx.destination);
    o.type = 'sawtooth';
    const s = ctx.currentTime;
    o.frequency.setValueAtTime(startFreq, s);
    o.frequency.linearRampToValueAtTime(endFreq, s + dur / 2);
    o.frequency.linearRampToValueAtTime(startFreq, s + dur);
    g.gain.setValueAtTime(0.001, s);
    g.gain.exponentialRampToValueAtTime(vol, s + 0.05);
    g.gain.exponentialRampToValueAtTime(0.001, s + dur);
    o.start(s); o.stop(s + dur + 0.02);
  } catch (e) { /* 忽略音频错误 */ }
}
function testSoundAlert() {
  const sel = document.getElementById('set_soundType');
  const t = sel ? sel.value : 'ding';
  playReminderSound(t);
  const label = (SOUND_TYPE_OPTIONS.find(x => x[0] === t) || ['', '提醒声音'])[1];
  showToast('已播放提示音：' + label, 'info');
}

async function saveSettings() {
  // 仅保存本机同步 / 声音设置（俱乐部名称与门票价由「保存俱乐部信息」单独同步到服务器）
  const prev = Store.getSettings() || {};
  const soundTypeEl = document.getElementById('set_soundType');
  const merged = Object.assign({}, prev, {
    syncServer: document.getElementById('set_syncServer').value.trim(), // 留空 = 自动跟随当前页面地址
    autoSync: document.getElementById('set_autoSync').checked,
    soundEnabled: document.getElementById('set_soundEnabled').checked,
    soundType: soundTypeEl ? soundTypeEl.value : (prev.soundType || 'ding'), // 最后 5 秒提示音
  });
  Store.saveSettings(merged);

  adminApi('/api/admin/config', { method: 'POST', body: JSON.stringify({ soundType: merged.soundType }) }).catch(() => {});

  if (merged.autoSync) {
    SyncManager.connectWS(merged.syncServer || Store.deriveSyncServer(''));
  } else {
    SyncManager.disconnectWS();
  }
  updateSyncStatus();
  showToast('本机设置已保存', 'success');
}

function testSyncConnection() {
  const raw = document.getElementById('set_syncServer').value.trim();
  // 留空 = 自动使用当前页面地址（本机即服务器）
  const serverUrl = raw || Store.deriveSyncServer('');
  showToast('正在连接 ' + serverUrl + ' ...', 'info');
  SyncManager.connectWS(serverUrl);
  setTimeout(() => {
    if (SyncManager.isWSConnected()) {
      showToast('连接成功：' + serverUrl, 'success');
      updateSyncStatus(true);
    } else {
      showToast('连接失败，请检查服务器是否运行', 'error');
      updateSyncStatus(false);
    }
  }, 3000);
}

function disconnectSync() {
  SyncManager.disconnectWS();
  updateSyncStatus(false);
  showToast('已断开同步连接', 'info');
}

// 比赛历史详情（报名/参赛/带入/进圈/冠军等详细信息） =======
// 选手档案「最近战绩」→ 点开单场比赛详细记录（服务器历史快照，与本机数据无关）
async function showAdminHistoryDetail(tid, name, date) {
  // 旧战绩可能没有 tournamentId：退化为「赛事名 + 日期」反查（服务端支持）
  const cleanId = (tid && tid !== 'undefined' && tid !== 'null') ? String(tid) : '';
  const nm = String(name || '').trim();
  if (!cleanId && !nm) return showToast('该场次缺少比赛编号与名称（旧数据），无法查看详情', 'warning');
  const qs = [];
  if (nm) qs.push('name=' + encodeURIComponent(nm));
  if (date) qs.push('date=' + encodeURIComponent(String(date).slice(0, 10)));
  // ⚠️ 整段都包在 try 里：加载态渲染 / 接口 / 详情渲染任何一步出错，都要弹提示告知用户，
  //    绝不能再出现「点了什么都没发生」（异常跑到 try 外面会被静默吞掉）。
  try {
    showModal({ title: '比赛详情', body: loadingInlineHtml(), footer: '<button class="btn" onclick="closeModal()">关闭</button>', size: 'lg' });
    const data = await adminApi('/api/tournament-history/' + encodeURIComponent(cleanId || 'by-name') + (qs.length ? '?' + qs.join('&') : ''));
    const t = data.tournament || {};
    const standings = (data.standings || []).slice().sort((a, b) => (a.position || 99) - (b.position || 99));
    const stats = data.stats || {};
    const fmtT = (v) => (v ? fmtDateTime(v) : '—');
    const statusMap = { pending: '待开始', running: '进行中', paused: '已暂停', finished: '已结束' };
    const statusText = statusMap[t.status] || t.status || '';
    const typeLabel = ADMIN_TOURNAMENT_TYPE_LABELS[t.type] || '日赛';
    // 无结算快照时服务端会用「赛事镜像 + 各账号战绩」还原一份简化明细，这里明确告知，避免误以为数据缺失
    const synHint = data.synthesized
      ? `<div style="margin:8px 0 10px;padding:8px 10px;border-radius:8px;background:var(--color-bg-soft);font-size:12px;color:var(--color-text-dim);">
          该场无完整结算快照，已按账号战绩还原名次与奖励（仅供查阅，不影响任何统计）。</div>`
      : '';
    // 头部：赛事名 + 类型徽章 + 状态 + 起止时间 + 赛事标签
    const admTags = Array.isArray(t.tags) ? t.tags : [];
    const head = `
      <div style="text-align:center;margin-bottom:6px;">
        <div style="font-size:18px;font-weight:700;display:flex;justify-content:center;align-items:center;gap:8px;flex-wrap:wrap;">
          ${escapeHtml(t.name || '未命名比赛')}<span class="th-badge">${escapeHtml(typeLabel)}</span>
        </div>
        <div style="font-size:12px;color:var(--color-text-dim);margin-top:5px;">
          ${statusText ? statusText + ' · ' : ''}${fmtT(t.startedAt)} → ${fmtT(t.finishedAt)}
        </div>
        ${admTags.length ? `<div style="display:flex;justify-content:center;flex-wrap:wrap;gap:6px;margin-top:8px;">${admTags.map(x => `<span style="font-size:12px;color:#ffd76a;padding:2px 10px;border-radius:999px;background:rgba(255,193,7,.12);border:1px solid rgba(255,193,7,.4);">${escapeHtml(x)}</span>`).join('')}</div>` : ''}
      </div>${synHint}`;
    // 赛事统计卡：报名 / 剩余 / 总Rebuy / 总Addon / 起始筹码（有值才显示，避免空卡）
    // 注：不显示现金类字段——本系统奖励为门票/月票/积分；快照里的 prizePool 只是按买入折算的内部参考值，展示会误导
    const statBox = (n, l) => `<div style="flex:1;min-width:88px;text-align:center;padding:10px 6px;border-radius:10px;background:var(--color-bg-soft);">
      <div style="font-size:20px;font-weight:700;color:var(--color-gold);line-height:1.2;">${n}</div>
      <div style="font-size:11px;color:var(--color-text-dim);margin-top:3px;">${l}</div></div>`;
    // 无结算快照的兜底路径没有 stats：用名次表现场汇总（rebuyCount/addonCount 已随账号战绩持久化）
    const sumRebuy = (stats.rebuyCount !== undefined && stats.rebuyCount !== null)
      ? stats.rebuyCount : standings.reduce((a, s) => a + (s.rebuyCount || 0), 0);
    const sumAddon = (stats.addonCount !== undefined && stats.addonCount !== null)
      ? stats.addonCount : standings.reduce((a, s) => a + (s.addonCount || 0), 0);
    const statItems = [];
    const totalPlayers = stats.totalPlayers || t.totalPlayers || standings.length;
    if (totalPlayers) statItems.push(statBox(totalPlayers, '报名人数'));
    if (typeof stats.remainingPlayers === 'number') statItems.push(statBox(stats.remainingPlayers, '剩余'));
    if (sumRebuy) statItems.push(statBox(sumRebuy, '总Rebuy'));
    if (sumAddon) statItems.push(statBox(sumAddon, '总Addon'));
    if (t.startingStack) statItems.push(statBox(Number(t.startingStack).toLocaleString('zh-CN'), '起始筹码'));
    const summary = statItems.length
      ? `<div style="display:flex;gap:8px;margin:10px 0 12px;flex-wrap:wrap;">${statItems.join('')}</div>`
      : '';
    // 比赛规则：报名 / 重购 / 附加 / 盲注结构 / 桌容量 / 奖励圈 / 各级窗口规则（取自结算快照，有值才显示）
    const infoCell = (l, v) => `<div style="flex:1;min-width:110px;padding:6px 10px;border-radius:8px;background:var(--color-bg-soft);">
      <div style="font-size:11px;color:var(--color-text-dim);">${l}</div>
      <div style="font-size:13px;font-weight:600;margin-top:2px;">${v}</div></div>`;
    const infoItems = [];
    if (t.entryTickets !== undefined && t.entryTickets !== null) infoItems.push(infoCell('报名门票', `${t.entryTickets} 张`));
    if (t.buyIn) infoItems.push(infoCell('报名费', `¥${Number(t.buyIn).toLocaleString('zh-CN')}`));
    if (t.rebuyTickets !== undefined && t.rebuyTickets !== null) infoItems.push(infoCell('重购门票', `${t.rebuyTickets} 张/次`));
    if (t.addonTickets !== undefined && t.addonTickets !== null) infoItems.push(infoCell('附加门票', `${t.addonTickets} 张/次`));
    if (t.startingStack) infoItems.push(infoCell('起始筹码', Number(t.startingStack).toLocaleString('zh-CN')));
    if (t.blindStructureName) infoItems.push(infoCell('盲注结构', escapeHtml(t.blindStructureName)));
    if (t.tableSize) infoItems.push(infoCell('桌容量', `${t.tableSize} 人/桌`));
    if (t.payoutPlaces) infoItems.push(infoCell('奖励圈', `${t.payoutPlaces} 人`));
    if (stats.tableCount) infoItems.push(infoCell('桌数', `${stats.tableCount} 桌`));
    // 级别时长：分阶段配置（levelDurations）显示「前 N 级 X 分 · 之后 Y 分」，否则单一时长
    if (t.levelDurations && typeof t.levelDurations === 'object') {
      const early = Math.round((t.levelDurations.earlyDuration || 0) / 60);
      const late = Math.round((t.levelDurations.lateDuration || 0) / 60);
      const th = typeof t.levelDurations.lateLevelStart === 'number' ? t.levelDurations.lateLevelStart : 11;
      if (early || late) infoItems.push(infoCell('级别时长', `前 ${th - 1} 级 ${early}分 · 之后 ${late}分`));
    } else if (t.levelDuration) {
      infoItems.push(infoCell('级别时长', `${Math.round(t.levelDuration / 60)} 分/级`));
    }
    // Rebuy 窗口：是否开启 / 截止级别 / 次数上限（0 = 不限）
    if (t.rebuyEnabled) {
      const times = t.rebuyMaxTimes > 0 ? `限 ${t.rebuyMaxTimes} 次` : '不限次';
      infoItems.push(infoCell('Rebuy 窗口', `前 ${t.rebuyMaxLevels || 6} 级 · ${times}`));
    }
    // Addon 窗口：是否开启 / 截止级别 / 次数上限 / 附加筹码
    if (t.addonEnabled) {
      const times = t.addonMaxTimes > 0 ? `限 ${t.addonMaxTimes} 次` : '不限次';
      infoItems.push(infoCell('Addon 窗口', `前 ${t.addonMaxLevels || 6} 级 · ${times}${t.addonStack ? ` · +${Number(t.addonStack).toLocaleString('zh-CN')}` : ''}`));
    }
    if (t.maxPlayers > 0) infoItems.push(infoCell('人数上限', `${t.maxPlayers} 人`));
    if (t.maxTables > 0) infoItems.push(infoCell('桌数上限', `${t.maxTables} 桌`));
    if (t.signupDeadlineMinutes > 0) infoItems.push(infoCell('报名截止', `赛前 ${t.signupDeadlineMinutes} 分钟`));
    if (t.lateRegLevels > 0) infoItems.push(infoCell('迟到报名', `前 ${t.lateRegLevels} 级`));
    if (t.breakInterval > 0) infoItems.push(infoCell('休息', `每 ${t.breakInterval} 级休 ${Math.round((t.breakDuration || 600) / 60)} 分`));
    if (t.paymentMode) infoItems.push(infoCell('支付方式', ({ ticket: '仅门票', balance: '仅余额', both: '门票或余额' })[t.paymentMode] || escapeHtml(String(t.paymentMode))));
    const rulesHtml = infoItems.length
      ? `<div style="font-size:13px;font-weight:600;margin:2px 0 8px;">📋 比赛规则</div>
         <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px;">${infoItems.join('')}</div>`
      : '';
    // 盲注结构完整级别表：级别 / 小盲 / 大盲 / 前注 / 时长（结算快照固化，与本场实际一致；标注最终到达级别）
    let blindHtml = '';
    const blinds = Array.isArray(t.blindStructure) ? t.blindStructure : [];
    if (blinds.length) {
      const isEnt = !!(t.type && String(t.type).startsWith('entertainment'));
      const finalLevel = Math.max(0, parseInt(t.currentLevel, 10) || 0);
      const blindRows = blinds.map((lv, i) => {
        const isFinal = i === finalLevel;
        const durMin = Math.round(Store.getLevelDuration(t, i) / 60);
        return `<tr${isFinal ? ' style="background:rgba(212,175,55,.10);"' : ''}>
          <td style="width:96px;">${isEnt ? (i + 1) : escapeHtml(lv.name || ('Level ' + (i + 1)))}${isFinal ? ' <span class="badge badge-running">最终</span>' : ''}</td>
          <td style="text-align:right;">${lv.sb}</td>
          <td style="text-align:right;">${lv.bb}</td>
          <td style="text-align:right;">${lv.ante || 0}</td>
          <td style="text-align:right;">${durMin}分</td>
        </tr>`;
      }).join('');
      blindHtml = `<div style="font-size:13px;font-weight:600;margin:2px 0 8px;">🃏 盲注结构（${escapeHtml(t.blindStructureName || '自定义')} · ${blinds.length} 级）</div>
        <div style="margin-bottom:12px;"><table class="data-table"><thead><tr>
          <th>级别</th><th style="text-align:right;">小盲</th><th style="text-align:right;">大盲</th><th style="text-align:right;">前注</th><th style="text-align:right;">时长</th>
        </tr></thead><tbody>${blindRows}</tbody></table></div>`;
    }
    // 奖励圈配置：逐名次展示门票 / 月票 / 积分 / 自定义奖励（与实际发奖同源）
    let payoutHtml = '';
    if (t.payoutPlaces > 0) {
      const payoutRows = [];
      for (let i = 0; i < t.payoutPlaces; i++) {
        const tk = (parseInt((t.payoutTickets || [])[i], 10) || 0);
        const mt = (parseInt((t.payoutMonthlyTickets || [])[i], 10) || 0);
        const pt = (parseInt((t.payoutPoints || [])[i], 10) || 0);
        const customs = (t.customRewards || []).map(c => ({ name: c.name || '奖励', v: (parseInt((c.values || [])[i], 10) || 0) })).filter(x => x.v > 0);
        const posTitle = (i + 1) === 1 ? '🥇 冠军' : (i + 1) === 2 ? '🥈 亚军' : (i + 1) === 3 ? '🥉 季军' : `第${i + 1}名`;
        const parts = [];
        if (tk) parts.push(`🎫 ${tk}`);
        if (mt) parts.push(`🎟 ${mt}`);
        if (pt) parts.push(`⭐ ${pt}`);
        customs.forEach(x => parts.push(`${escapeHtml(x.name)}×${x.v}`));
        payoutRows.push(`<tr>
          <td style="width:80px;">${posTitle}</td>
          <td style="text-align:right;">${parts.length ? parts.join(' · ') : '<span style="color:var(--color-text-dim);">—</span>'}</td>
        </tr>`);
      }
      payoutHtml = `<div style="font-size:13px;font-weight:600;margin:2px 0 8px;">🎁 奖励圈配置（${t.payoutPlaces} 人）</div>
        <div style="margin-bottom:12px;"><table class="data-table"><tbody>${payoutRows.join('')}</tbody></table></div>`;
    }
    // 完整名次表：名次 / 选手 / 筹码 / Rebuy / Addon / 状态 / 名次奖励
    const rows = standings.map(s => {
      const pos = s.position;
      const medal = pos === 1 ? '🥇' : pos === 2 ? '🥈' : pos === 3 ? '🥉' : `#${pos}`;
      const c = s.cash || {};
      const reward = [c.tickets ? `🎫+${c.tickets}` : '', c.monthly ? `🎟+${c.monthly}` : '', c.points ? `⭐+${c.points}` : '']
        .concat((c.custom || []).map(x => `${escapeHtml(x.name || '奖励')}×${x.value}`)).filter(Boolean).join(' · ');
      const stText = s.status === 'eliminated' ? '已淘汰' : (s.status === 'playing' ? '在赛' : (s.status || ''));
      return `<tr>
        <td style="width:52px;">${medal}</td>
        <td>${adminAvatarHtml(s.avatar, s.name)}${escapeHtml(s.name || '—')}${s.memberNo ? ` <span style="color:var(--color-text-dim);font-size:11px;">#${String(s.memberNo).padStart(7, '0')}</span>` : ''}</td>
        <td style="text-align:right;">${(s.stack || 0).toLocaleString('zh-CN')}</td>
        <td style="text-align:right;">${s.rebuyCount || 0}</td>
        <td style="text-align:right;">${s.addonCount || 0}</td>
        <td style="text-align:center;">${stText || '—'}</td>
        <td style="text-align:right;">${reward || '<span style="color:var(--color-text-dim);">—</span>'}</td>
      </tr>`;
    }).join('');
    const bodyHtml = `
      ${head}
      ${summary}
      ${rulesHtml}
      ${payoutHtml}
      ${blindHtml}
      <div class="tx-detail-scroll" style="max-height:52vh;overflow:auto;">
        <table class="data-table"><thead><tr>
          <th style="width:52px;">名次</th><th>选手</th><th style="text-align:right;">筹码</th>
          <th style="text-align:right;">Rebuy</th><th style="text-align:right;">Addon</th>
          <th style="text-align:center;">状态</th><th style="text-align:right;">名次奖励</th>
        </tr></thead><tbody>${rows}</tbody></table>
      </div>`;
    showModal({ title: `比赛详情 · ${escapeHtml(t.name || '')}`, body: bodyHtml, footer: '<button class="btn" onclick="closeModal()">关闭</button>', size: 'lg' });
  } catch (e) {
    showToast('加载比赛详情失败：' + (e.message || '网络异常'));
  }
}

async function showAdminTournamentDetail(tid) {
  const t = Store.getTournament(tid);
  if (!t) return;
  const isFinished = t.status === 'finished';
  // 仅已结束的比赛存在「最终排名」；未开始/进行中的按桌位展示在赛名单，避免出现"冠军已产生"的假象
  let standings = isFinished
    ? Store.getFinalStandings(tid)
    : (t.players || []).slice().sort((a, b) => (a.tableNo || 1) - (b.tableNo || 1) || (a.seatNo || 1) - (b.seatNo || 1));
  // 已结束：从服务端拉最新身份覆盖昵称/头像（用户改资料后「后台查看详情」也要同步到最新）
  if (isFinished) {
    try {
      const _h = await adminApi('/api/tournament-history/' + encodeURIComponent(tid));
      const _ss = (_h && Array.isArray(_h.standings)) ? _h.standings : [];
      if (_ss.length) {
        const _byId = new Map(_ss.filter(x => x && x.memberId).map(x => [String(x.memberId), x]));
        const _byNo = new Map(_ss.filter(x => x && x.memberNo != null && x.memberNo !== '').map(x => [String(x.memberNo), x]));
        const _byName = new Map(_ss.map(x => [String(x.name || '').trim(), x]));
        standings = standings.map(s => {
          const srv = (s.memberId && _byId.get(String(s.memberId)))
            || (s.memberNo != null && s.memberNo !== '' && _byNo.get(String(s.memberNo)))
            || _byName.get(String(s.name || '').trim());
          if (!srv) return s;
          return Object.assign({}, s, { name: srv.name || s.name, avatar: (srv.avatar !== undefined ? srv.avatar : s.avatar) });
        });
      }
    } catch (e) { /* 服务端不可用：降级用本地数据 */ }
  }
  const stats = Store.getTournamentStats(tid);
  const statusMap = { pending: '待开始', running: '进行中', paused: '已暂停', finished: '已结束' };
  const players = t.players || [];
  const totalPlayers = players.length;
  const alive = players.filter(p => p.status !== 'eliminated').length;
  const eliminated = totalPlayers - alive;
  const totalRebuys = players.reduce((s, p) => s + (p.rebuyCount || 0), 0);
  const totalAddons = players.reduce((s, p) => s + (p.addonCount || 0), 0);
  const payoutPlaces = t.payoutPlaces || 0;
  const customRewards = t.customRewards || [];
  const champion = isFinished ? standings.find(s => s.position === 1) : null;
  const inMoneyCount = payoutPlaces > 0 ? Math.min(payoutPlaces, standings.length) : standings.filter(s => s.prize > 0).length;

  const statBox = (num, label, color) => `
    <div style="background:var(--color-bg-2);border-radius:8px;padding:10px 4px;text-align:center;">
      <div style="font-size:18px;font-weight:800;${color ? 'color:' + color + ';' : ''}">${num}</div>
      <div style="font-size:11px;color:var(--color-text-dim);">${label}</div>
    </div>`;

  // 头像安全渲染
  const avatarHtml = (p) => {
    const name = p.name || '?';
    const isImg = !!(p.avatar && /^data:image\/(png|jpe?g|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(p.avatar));
    if (isImg) return `<img src="${p.avatar}" style="width:28px;height:28px;border-radius:50%;object-fit:cover;">`;
    const text = p.avatar ? escapeHtml(p.avatar) : escapeHtml(name.charAt(0).toUpperCase());
    return `<div style="width:28px;height:28px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-size:14px;font-weight:700;background:var(--color-bg-2);border:1px solid var(--color-border);">${text}</div>`;
  };

  // 选手明细
  let rowsHtml = '';
  if (standings.length === 0) {
    rowsHtml = '<tr><td colspan="9" style="text-align:center;color:var(--color-text-dim);">暂无选手数据</td></tr>';
  } else {
    rowsHtml = standings.map((p, idx) => {
      // 比赛未结束时不显示名次/冠军/进圈/奖励，只按在赛/淘汰呈现
      const rankBadge = isFinished
        ? `<span class="badge ${p.position <= 3 ? 'badge-running' : 'badge-pending'}">${p.position}</span>`
        : '<span style="color:var(--color-text-dim);">·</span>';
      let hasCustom = false;
      customRewards.forEach(c => { if ((parseInt((c.values || [])[p.position - 1], 10) || 0) > 0) hasCustom = true; });
      // 完赛状态显示名次口语：冠军 / 亚军 / 季军 / 第N名（不再笼统显示「进圈」）
      const placeTitle = p.position === 1 ? '🏆 冠军'
        : p.position === 2 ? '🥈 亚军'
        : p.position === 3 ? '🥉 季军'
        : `第${p.position}名`;
      const cashTag = !isFinished
        ? (p.status === 'eliminated' ? '已淘汰' : '在赛')
        : ((payoutPlaces > 0 && p.position <= payoutPlaces) || hasCustom || p.prize > 0) ? placeTitle
        : (p.status === 'eliminated' ? '已淘汰' : '在赛');
      const inPayout = isFinished && payoutPlaces > 0 && p.position <= payoutPlaces;
      const tk = inPayout ? (parseInt((t.payoutTickets || [])[p.position - 1], 10) || 0) : 0;
      const mt = inPayout ? (parseInt((t.payoutMonthlyTickets || [])[p.position - 1], 10) || 0) : 0;
      const pt = inPayout ? (parseInt((t.payoutPoints || [])[p.position - 1], 10) || 0) : 0;
      const rewardParts = [];
      if (tk > 0) rewardParts.push('🎫' + tk);
      if (mt > 0) rewardParts.push('🗓' + mt);
      if (pt > 0) rewardParts.push('⭐' + pt);
      customRewards.forEach(c => {
        const v = parseInt((c.values || [])[p.position - 1], 10) || 0;
        if (v > 0) rewardParts.push(escapeHtml(c.name || '奖励') + v);
      });
      const rewardText = !isFinished ? '—' : (rewardParts.length ? rewardParts.join(' ') : (inPayout ? '—' : '-'));
      return `
        <tr>
          <td style="text-align:center;">${rankBadge}</td>
          <td style="text-align:center;">${avatarHtml(p)}</td>
          <td><strong>${escapeHtml(p.name)}</strong>${p.freeReason ? `<span class="badge badge-success" style="margin-left:4px;" title="白名单免门票报名">免票·${escapeHtml(p.freeReason)}</span>` : ''}</td>
          <td>${p.tableNo}桌/${p.seatNo}号</td>
          <td>${(p.stack || 0).toLocaleString()}</td>
          <td>${p.rebuyCount || 0}</td>
          <td>${p.addonCount || 0}</td>
          <td>${cashTag}</td>
          <td style="color:var(--color-gold);font-weight:600;">${rewardText}</td>
        </tr>`;
    }).join('');
  }

  // 配置摘要
  const configItems = [];
  if (t.startTime) configItems.push(`开赛 ${new Date(t.startTime).toLocaleString('zh-CN')}`);
  if (t.signupDeadlineMinutes > 0) configItems.push(`报名截止赛前 ${t.signupDeadlineMinutes} 分钟`);
  if (t.lateRegLevels > 0) configItems.push(`迟到报名前 ${t.lateRegLevels} 级`);
  if (t.rebuyEnabled) configItems.push(`Rebuy 前 ${t.rebuyMaxLevels || 6} 级 / 限 ${t.rebuyMaxTimes || 0} 次`);
  if (t.addonEnabled) configItems.push(`Addon 前 ${t.addonMaxLevels || 6} 级 / 限 ${t.addonMaxTimes || 0} 次`);
  if (t.breakInterval > 0) configItems.push(`每 ${t.breakInterval} 级休息 ${Math.round((t.breakDuration || 600) / 60)} 分钟`);
  const configLine = configItems.join(' · ') || '无额外配置';

  // 盲注级别表
  const breakLevels = [];
  if (t.breakInterval > 0) {
    for (let i = t.breakInterval; i < t.blindStructure.length; i += t.breakInterval) {
      breakLevels.push(i - 1);
    }
  }
  let blindRows = '';
  const isEnt = !!(t.type && t.type.startsWith('entertainment'));
  for (let i = 0; i < t.blindStructure.length; i++) {
    const level = t.blindStructure[i];
    const isCurrent = i === t.currentLevel;
    const isPassed = i < t.currentLevel;
    const hasBreak = breakLevels.includes(i);
    blindRows += `
      <tr class="${isCurrent ? 'current-level' : ''}">
        <td>${isEnt ? (i + 1) : (level.name || 'Level ' + (i + 1))}</td>
        <td>${level.sb}</td>
        <td>${level.bb}</td>
        <td>${level.ante || 0}</td>
        <td>${Math.round(Store.getLevelDuration(t, i) / 60)}分</td>
        <td>${hasBreak ? '<span class="badge badge-pending">休息</span>' : ''}</td>
        <td>${isCurrent ? '<span class="badge badge-running">当前</span>' : isPassed ? '<span class="badge badge-finished">已过</span>' : ''}</td>
      </tr>`;
  }

  // 奖励圈表（动态列：固定列仅当存在非零值时显示；自定义列始终显示）
  const showTickets = payoutPlaces > 0 && (t.payoutTickets || []).some(v => parseInt(v, 10) > 0);
  const showMonthly = payoutPlaces > 0 && (t.payoutMonthlyTickets || []).some(v => parseInt(v, 10) > 0);
  const showPoints = payoutPlaces > 0 && (t.payoutPoints || []).some(v => parseInt(v, 10) > 0);
  const hasPayout = payoutPlaces > 0 || customRewards.length > 0;
  let payoutHeader = '<tr><th>名次</th>' +
    (showTickets ? '<th>奖励门票</th>' : '') +
    (showMonthly ? '<th>月票</th>' : '') +
    (showPoints ? '<th>奖励积分</th>' : '') +
    customRewards.map(c => `<th>${escapeHtml(c.name || '自定义')}</th>`).join('') +
    '</tr>';
  let payoutRows = '';
  if (hasPayout) {
    // 行数取 payoutPlaces 与自定义奖励最大名次（含正值）的上限，
    // 避免仅设自定义奖励（payoutPlaces=0）时表头有列却无数据行的空表。
    let maxCustomIdx = 0;
    (t.customRewards || []).forEach(c => { (c.values || []).forEach((v, idx) => { if (parseInt(v, 10) > 0 && idx + 1 > maxCustomIdx) maxCustomIdx = idx + 1; }); });
    const rowCount = Math.max(payoutPlaces, maxCustomIdx);
    for (let i = 0; i < rowCount; i++) {
      const tk = parseInt((t.payoutTickets || [])[i], 10) || 0;
      const mt = parseInt((t.payoutMonthlyTickets || [])[i], 10) || 0;
      const pt = parseInt((t.payoutPoints || [])[i], 10) || 0;
      payoutRows += '<tr><td>第 ' + (i + 1) + ' 名</td>' +
        (showTickets ? `<td>${tk > 0 ? '🎫 ' + tk : '-'}</td>` : '') +
        (showMonthly ? `<td>${mt > 0 ? '🗓 ' + mt : '-'}</td>` : '') +
        (showPoints ? `<td>${pt > 0 ? '⭐ ' + pt : '-'}</td>` : '') +
        customRewards.map(c => {
          const v = parseInt((c.values || [])[i], 10) || 0;
          return `<td>${v > 0 ? v : '-'}</td>`;
        }).join('') +
        '</tr>';
    }
  } else {
    const totalCols = 1 + (showTickets ? 1 : 0) + (showMonthly ? 1 : 0) + (showPoints ? 1 : 0) + customRewards.length;
    payoutRows = `<tr><td colspan="${totalCols}" style="text-align:center;color:var(--color-text-dim);">未设置奖励圈</td></tr>`;
  }

  showModal({
    title: `比赛详情 - ${t.name}`,
    body: `
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;flex-wrap:wrap;gap:6px;">
        <span class="badge badge-running">${statusMap[t.status] || t.status}</span>
        <span style="font-size:12px;color:var(--color-text-dim);">
          盲注: ${escapeHtml(t.blindStructureName || '自定义')} · 起始: ${(t.startingStack || 0).toLocaleString()} · ${formatLevelDurations(t)}
        </span>
      </div>
      <div style="display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin-bottom:12px;">
        ${statBox(totalPlayers, '报名人数', 'var(--color-blue)')}
        ${statBox(alive, '在赛人数', 'var(--color-green)')}
        ${statBox(eliminated, '淘汰人数', 'var(--color-red)')}
        ${statBox(stats.tableCount || 0, '桌数')}
        ${statBox(totalRebuys, '总Rebuy', 'var(--color-orange)')}
        ${statBox(totalAddons, '总Addon')}
        ${statBox(payoutPlaces > 0 && isFinished ? inMoneyCount + '/' + payoutPlaces : '—', '进圈', 'var(--color-gold)')}
        ${statBox(isFinished && champion ? escapeHtml(champion.name) : '—', '冠军', 'var(--color-gold)')}
      </div>
      <div style="font-size:12px;color:var(--color-text-dim);margin-bottom:14px;line-height:1.6;">
        ${configLine}
      </div>

      <div style="font-size:14px;font-weight:600;margin-bottom:8px;">&#128101; 选手明细（${isFinished ? '最终排名' : '当前参赛名单'} · 按${isFinished ? '名次' : '桌位'}排序）</div>
      <table class="data-table" style="margin-bottom:16px;">
        <thead><tr><th>名次</th><th>头像</th><th>昵称</th><th>桌位</th><th>筹码</th><th>Rebuy</th><th>Addon</th><th>状态</th><th>奖励</th></tr></thead>
        <tbody>${rowsHtml}</tbody>
      </table>

      <div style="font-size:14px;font-weight:600;margin-bottom:8px;">&#127942; 奖励圈设置</div>
      <table class="data-table" style="margin-bottom:16px;">
        <thead>${payoutHeader}</thead>
        <tbody>${payoutRows}</tbody>
      </table>

      <div style="font-size:14px;font-weight:600;margin-bottom:8px;">&#128176; 盲注级别表</div>
      <table class="data-table">
        <thead><tr><th>级别</th><th>小盲 (SB)</th><th>大盲 (BB)</th><th>前注 (Ante)</th><th>时长</th><th>休息</th><th>状态</th></tr></thead>
        <tbody>${blindRows}</tbody>
      </table>
    `,
    footer: `
      <button class="btn" onclick="closeModal()">关闭</button>
      ${isSuperAdminMe() ? `<button class="btn btn-gold" onclick="exportTournamentCSV('${tid}')">&#128196; 导出CSV</button>` : ''}
    `,
  });
}

// 结果导出 =======
function showExportModal(tid) {
  const t = Store.getTournament(tid);
  if (!t) return;
  const standings = Store.getFinalStandings(tid);
  const stats = Store.getTournamentStats(tid);
  const isFinished = t.status === 'finished';

  let rowsHtml = '';
  if (standings.length === 0) {
    rowsHtml = '<tr><td colspan="7" style="text-align:center; color:var(--color-text-dim);">暂无选手数据</td></tr>';
  } else {
    for (const p of standings.slice(0, 20)) {
      const rw = Store.computePlayerReward(t, p.position);
      const rwStr = [
        rw.tickets ? '🎫' + rw.tickets : '',
        rw.monthly ? '🗓' + rw.monthly : '',
        rw.points ? '⭐' + rw.points : '',
        ...rw.custom.map(c => escapeHtml(c.name || '自定义') + '×' + c.value),
      ].filter(Boolean).join(' ') || '—';
      rowsHtml += `
        <tr>
          <td><span class="badge ${p.position <= 3 ? 'badge-running' : 'badge-pending'}">${p.position}</span></td>
          <td>${adminAvatarHtml(p.avatar, p.name)}<strong>${escapeHtml(p.name)}</strong></td>
          <td>${p.tableNo}桌/${p.seatNo}号</td>
          <td>${p.stack.toLocaleString()}</td>
          <td>${p.rebuyCount || 0} / ${p.addonCount || 0}</td>
          <td>${p.status === 'eliminated' ? '已淘汰' : '在赛'}</td>
          <td style="color: var(--color-gold); font-weight: 600;">${rwStr}</td>
        </tr>`;
    }
  }

  // 比赛本地会员流水（该比赛相关，如报名/退赛/Rebuy/Addon）
  const localTxs = Store.getTransactions(500).filter(tx => tx.tournamentId === tid).slice(0, 20);
  const txRows = localTxs.length === 0
    ? '<tr><td colspan="4" style="text-align:center;color:var(--color-text-dim);">该比赛暂无本地会员流水（线上用户流水在导出中包含）</td></tr>'
    : localTxs.map(tx => `
        <tr>
          <td style="color:var(--color-text-dim);">${fmtDateTime(tx.createdAt)}</td>
          <td><span class="badge badge-pending">${txTypeMap2[tx.type] || tx.type}</span></td>
          <td style="color:var(--color-text-dim);">${escapeHtml(tx.desc || '')}</td>
          <td>${txChangeCell(tx)}</td>
        </tr>`).join('');

  showModal({
    title: `导出结果 - ${t.name}`,
    body: `
      <div style="display: flex; gap: 10px; margin-bottom: 16px; flex-wrap: wrap;">
        ${isSuperAdminMe() ? `<button class="btn btn-primary" onclick="exportTournamentCSV('${tid}')">&#128196; 导出 CSV (Excel)</button>
        <button class="btn" onclick="exportTournamentJSON('${tid}')">&#128230; 导出 JSON</button>
        <button class="btn" onclick="printTournamentResult('${tid}')">&#128424; 打印成绩单</button>
        <button class="btn btn-gold" onclick="exportTournamentTransactionsCSV('${tid}')">&#128179; 导出比赛流水</button>` : '<span style="color:var(--color-text-dim);font-size:12px;">仅超级管理员可导出/打印</span>'}
      </div>
      <div class="bulk-hint" style="margin-bottom: 12px;">
        总人数 ${stats.totalPlayers} | 剩余 ${stats.remainingPlayers} | 当前桌数 ${stats.tableCount} | 报名 ${entryTicketsOf(t) > 0 ? entryTicketsOf(t) + ' 张/人' : '免门票'} | 奖励圈 ${t.payoutPlaces || 0} 名
        ${isFinished ? '' : '<br>提示: 比赛尚未结束，当前排名仅供参考。'}
      </div>
      <table class="data-table">
        <thead><tr><th>名次</th><th>昵称</th><th>桌位</th><th>筹码</th><th>Rebuy/Addon</th><th>状态</th><th>奖励</th></tr></thead>
        <tbody>${rowsHtml}</tbody>
      </table>
      <div style="font-size:14px;font-weight:600;margin-top:18px;">&#128179; 比赛流水与记录（本地会员，线上用户请用「导出比赛流水」）</div>
      <table class="data-table" style="margin-top:8px;">
        <thead><tr><th>时间</th><th>类型</th><th>说明</th><th>变动</th></tr></thead>
        <tbody>${txRows}</tbody>
      </table>
    `,
    footer: `<button class="btn" onclick="closeModal()">关闭</button>`,
  });
}

// 导出比赛流水（本地会员流水 + 服务器线上用户流水合并；仅超级管理员）
async function exportTournamentTransactionsCSV(tid) {
  if (!isSuperAdminMe()) { showToast('仅超级管理员可导出比赛流水', 'warning'); return; }
  const t = Store.getTournament(tid);
  if (!t) { showToast('比赛不存在', 'error'); return; }
  showToast('正在整理流水...', 'info');
  const esc = (v) => {
    const s = v === null || v === undefined ? '' : String(v);
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const rows = [['时间', '用户', '编号', '类型', '门票(张)', '月票', '冠军卡', '积分', '金额(¥)', '说明', '比赛']];
  // 1. 本地会员流水
  const localTxs = Store.getTransactions(500).filter(tx => tx.tournamentId === tid);
  for (const tx of localTxs) {
    const m = Store.getMember(tx.memberId);
    const sp = txAssetSplit(tx);
    rows.push([fmtDateTime(tx.createdAt), m ? m.name : tx.memberId, '', txTypeMap3[tx.type] || tx.type, sp[0] || '', sp[1] || '', sp[2] || '', sp[3] || '', (tx.amount || 0) !== 0 ? tx.amount : '', tx.desc || '', t.name]);
  }
  // 2. 服务器线上用户流水（比赛镜像存在时）
  try {
    const data = await adminApi('/api/admin/tournament-report?tournamentId=' + encodeURIComponent(tid));
    if (data.transactions) {
      for (const tx of data.transactions) {
        const sp = txAssetSplit(tx);
        rows.push([fmtDateTime(tx.createdAt), tx.nickname + (tx.phone ? '(' + tx.phone + ')' : ''), '#' + String(tx.memberNo || 0).padStart(7, '0'), txTypeMap3[tx.type] || tx.type, sp[0] || '', sp[1] || '', sp[2] || '', sp[3] || '', (tx.amount || 0) !== 0 ? tx.amount : '', tx.desc || '', tx.tournamentId === tid ? t.name : '']);
      }
    }
  } catch (e) { /* 服务器无镜像时忽略线上部分 */ }
  // 按时间排序
  const header = rows.shift();
  rows.sort((a, b) => new Date(a[0]) - new Date(b[0]));
  rows.unshift(header);
  const csv = rows.map(r => r.map(esc).join(',')).join('\r\n');
  const blob = new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `比赛流水_${t.name}_${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(url);
  showToast('比赛流水已导出', 'success');
}

// 导出 CSV（仅超级管理员）
function exportTournamentCSV(tid) {
  if (!isSuperAdminMe()) { showToast('仅超级管理员可导出比赛结果', 'warning'); return; }
  const t = Store.getTournament(tid);
  if (!t) return;
  const data = Store.buildExportData(tid);
  if (!data) return;

  const esc = (v) => {
    const s = v === null || v === undefined ? '' : String(v);
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };

  const rows = [
    ['比赛名称', data.tournament.name],
    ['俱乐部', Store.getSettings().clubName || data.tournament.clubName || ''],
    ['状态', { pending: '待开始', running: '进行中', paused: '已暂停', finished: '已结束' }[data.tournament.status] || data.tournament.status],
    ['报名需门票(张/人)', Math.max(1, data.tournament.entryTickets || 1)],
    ['起始筹码', data.tournament.startingStack],
    ['盲注结构', data.tournament.blindStructureName],
    ['参赛人数', data.stats.totalPlayers],
    ['剩余人数', data.stats.remainingPlayers],
    ['进圈人数', data.tournament.payoutPlaces || 0],
    ['桌数', data.stats.tableCount],
    ['开始时间', data.tournament.startedAt || ''],
    ['结束时间', data.tournament.finishedAt || ''],
    ['导出时间', data.exportDate],
    [],
    ['名次', '昵称', '电话', '桌号', '座位', '筹码', '状态', 'Rebuy', 'Addon', '奖励门票', '月票', '奖励积分', '自定义奖励', '支付方式', '淘汰时间'],
  ];

  for (const p of data.standings) {
    rows.push([
      p.position, p.name, p.phone, p.tableNo, p.seatNo, p.stack,
      p.status === 'eliminated' ? '已淘汰' : '在赛', p.rebuyCount, p.addonCount,
      p.rewardTickets || 0, p.rewardMonthly || 0, p.rewardPoints || 0,
      (p.rewardCustom || []).map(c => escapeHtml(c.name || '自定义') + '×' + c.value).join(' / '),
      (p.freeReason ? '白名单免票·' + p.freeReason : ({ manual: '手工', balance: '余额', ticket: '门票', whitelist: '白名单免票', champion_card: '门票+冠军卡', invitation: '邀请函', invitation_ticket: '邀请函+门票' }[p.paymentMethod] || p.paymentMethod)),
      p.eliminatedAt || '',
    ]);
  }

  const csv = rows.map(r => r.map(esc).join(',')).join('\r\n');
  const blob = new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `比赛结果_${t.name}_${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(url);
  showToast('CSV 已导出', 'success');
}

// 导出 JSON（完整数据；仅超级管理员）
function exportTournamentJSON(tid) {
  if (!isSuperAdminMe()) { showToast('仅超级管理员可导出比赛数据', 'warning'); return; }
  const t = Store.getTournament(tid);
  if (!t) return;
  const data = Store.buildExportData(tid);
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `比赛结果_${t.name}_${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(url);
  showToast('JSON 已导出', 'success');
}

// 打印成绩单（新窗口打印）
function printTournamentResult(tid) {
  if (!isSuperAdminMe()) { showToast('仅超级管理员可打印成绩单', 'warning'); return; }
  const t = Store.getTournament(tid);
  if (!t) return;
  const data = Store.buildExportData(tid);
  if (!data) return;

  const statusMap = { pending: '待开始', running: '进行中', paused: '已暂停', finished: '已结束' };
  const payMap = { manual: '手工', balance: '余额', ticket: '门票', whitelist: '白名单免票', champion_card: '门票+冠军卡', invitation: '邀请函', invitation_ticket: '邀请函+门票' };

  let rowsHtml = '';
  for (const p of data.standings) {
    const customStr = (p.rewardCustom || []).map(c => escapeHtml(c.name || '自定义') + '×' + c.value).join(' / ') || '-';
    rowsHtml += `
      <tr>
        <td class="rank-${p.position <= 3 ? p.position : 'other'}">${p.position}</td>
        <td>${p.name}</td>
        <td>${p.tableNo} 桌 ${p.seatNo} 号</td>
        <td>${p.stack.toLocaleString()}</td>
        <td>${p.rebuyCount} / ${p.addonCount}</td>
        <td>${p.status === 'eliminated' ? '已淘汰' : '在赛'}</td>
        <td class="rw">${p.rewardTickets ? '🎫' + p.rewardTickets : '-'}</td>
        <td class="rw">${p.rewardMonthly ? '🗓' + p.rewardMonthly : '-'}</td>
        <td class="rw">${p.rewardPoints ? '⭐' + p.rewardPoints : '-'}</td>
        <td class="rw">${customStr}</td>
        <td>${p.freeReason ? '免票·' + escapeHtml(p.freeReason) : (payMap[p.paymentMethod] || '-')}</td>
      </tr>`;
  }

  const w = window.open('', '_blank', 'width=900,height=700');
  if (!w) {
    showToast('请允许弹出窗口以打印成绩单', 'error');
    return;
  }
  w.document.write(`
    <!DOCTYPE html>
    <html lang="zh-CN">
    <head>
      <meta charset="UTF-8">
      <title>比赛成绩单 - ${t.name}</title>
      <style>
        * { box-sizing: border-box; margin: 0; padding: 0; }
        body { font-family: "Microsoft YaHei", "PingFang SC", sans-serif; padding: 32px; color: #1a1a2e; }
        h1 { font-size: 24px; margin-bottom: 4px; }
        .club { color: #888; font-size: 14px; margin-bottom: 20px; }
        .info-grid { display: flex; flex-wrap: wrap; gap: 8px 32px; font-size: 13px; color: #555; margin-bottom: 20px; border-bottom: 2px solid #1a1a2e; padding-bottom: 12px; }
        .info-grid b { color: #1a1a2e; }
        table { width: 100%; border-collapse: collapse; font-size: 13px; }
        th { background: #1a1a2e; color: #fff; padding: 8px 6px; text-align: left; }
        td { padding: 7px 6px; border-bottom: 1px solid #ddd; }
        tr:nth-child(even) td { background: #f7f7fa; }
        .rank-1 { color: #c9a227; font-weight: 800; }
        .rank-2 { color: #8c8c9a; font-weight: 700; }
        .rank-3 { color: #b87333; font-weight: 700; }
        .rw { font-weight: 600; }
        .footer { margin-top: 24px; font-size: 12px; color: #999; text-align: right; }
        @media print {
          body { padding: 12mm; }
          .no-print { display: none; }
        }
      </style>
    </head>
    <body>
      <h1>${t.name} - 成绩单</h1>
      <div class="club">${Store.getSettings().clubName || t.clubName || ''}</div>
      <div class="info-grid">
        <span>状态: <b>${statusMap[t.status] || t.status}</b></span>
        <span>参赛: <b>${data.stats.totalPlayers} 人</b></span>
        <span>桌数: <b>${data.stats.tableCount}</b></span>
        <span>进圈: <b>${t.payoutPlaces || 0} 人</b></span>
        <span>报名需门票: <b>${entryTicketsLabel(t)}</b></span>
        <span>起始筹码: <b>${data.tournament.startingStack.toLocaleString()}</b></span>
        <span>盲注结构: <b>${data.tournament.blindStructureName}</b></span>
        <span>开始: <b>${data.tournament.startedAt ? new Date(data.tournament.startedAt).toLocaleString('zh-CN') : '-'}</b></span>
        <span>结束: <b>${data.tournament.finishedAt ? new Date(data.tournament.finishedAt).toLocaleString('zh-CN') : '-'}</b></span>
      </div>
      <table>
        <thead>
          <tr><th>名次</th><th>昵称</th><th>桌位</th><th>筹码</th><th>Rebuy/Addon</th><th>状态</th><th>奖励门票</th><th>月票</th><th>奖励积分</th><th>自定义奖励</th><th>入场方式</th></tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
      <div class="footer">导出时间: ${new Date(data.exportDate).toLocaleString('zh-CN')} · ${Store.getSettings().clubName || t.clubName || ''} 比赛管理系统</div>
      <div class="no-print" style="margin-top: 16px; text-align: center;">
        <button onclick="window.print()" style="padding: 8px 24px; font-size: 14px; cursor: pointer;">🖨 打印</button>
      </div>
      <script>window.onload = function(){ setTimeout(function(){ window.print(); }, 300); };<\/script>
    </body>
    </html>
  `);
  w.document.close();
  w.focus();
}

// 完整备份 / 流水报表（仅超管，设置页面板） =======
const TASK_FREQ_LABELS = [
  ['daily', '每日'], ['weekly', '每周'], ['monthly', '每月'], ['quarterly', '每季度'], ['yearly', '每年'], ['custom', '每 N 天'],
];
function taskFreqOptions(cfg) {
  return TASK_FREQ_LABELS.map(([v, l]) => `<option value="${v}"${cfg && cfg.freq === v ? ' selected' : ''}>${l}</option>`).join('');
}
// 通用任务表单（kind: backup | report）
function taskFormHtml(kind, cfg, files, dir) {
  const isBk = kind === 'backup';
  const short = isBk ? '自动备份' : '流水报表';
  const freqBox = (cfg && cfg.freq === 'custom')
    ? `每 <input class="input" id="${kind}_everyDays" type="number" min="1" max="365" style="width:70px;" value="${cfg.everyDays || 7}"> 天`
    : '';
  const extraDay = (cfg && cfg.freq === 'weekly')
    ? `<select class="input" id="${kind}_weekDay" style="width:96px;">${['周一', '周二', '周三', '周四', '周五', '周六', '周日'].map((d, i) => `<option value="${i + 1}"${(cfg.weekDay || 1) === i + 1 ? ' selected' : ''}>${d}</option>`).join('')}</select>`
    : ((cfg && (cfg.freq === 'monthly' || cfg.freq === 'quarterly' || cfg.freq === 'yearly'))
      ? `每月第 <input class="input" id="${kind}_monthDay" type="number" min="1" max="31" style="width:56px;" value="${cfg.monthDay || 1}"> 天`
      : '');
  // 目录由服务端在本地文件管理器中打开，避免长列表滚动与逐项下载。
  return `
    <div style="font-size:12px;color:var(--color-text-dim);line-height:1.9;">
      ${isBk
        ? '一键备份包含<b>全部数据</b>（系统设置 / 管理员 / 注册用户 / 赛事镜像 / 历史成绩 / 操作记录 / 本地会员流水 / 充值订单 / 公告素材），并<b>递归扫描整个数据目录</b>（含子目录与未来扩展的数据文件），保存于服务器指定目录；服务器迁移时在目标机上传该文件点「恢复」即可（单文件即完整，含上传的公告图片与附件）。备份前会自动落盘，确保不遗漏任何最新变更。'
        : '报表数据源 = 服务器上的线上注册用户流水（充值 / 发门票 / 发月票 / 扣票 / 报名 / Rebuy / Addon…），导出「.csv 明细 + .html 汇总」双文件。'}
    </div>
    <div class="form-row" style="margin-top:10px;">
      <div class="form-group" style="flex:1.2;">
        <label class="form-label" style="display:flex;align-items:center;gap:6px;"><input type="checkbox" id="${kind}_enabled" ${cfg && cfg.enabled ? 'checked' : ''} onchange="document.getElementById('${kind}_saveBtn').classList.add('btn-warning')"> 启用定时${short}</label>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:4px;">
          <select class="input" id="${kind}_freq" style="width:110px;" onchange="document.getElementById('${kind}_saveBtn').classList.add('btn-warning')">${taskFreqOptions(cfg)}</select>
          <span style="font-size:13px;">时间 <input class="input" id="${kind}_time" type="time" style="width:110px;" value="${cfg ? String(cfg.hour).padStart(2, '0') + ':' + String(cfg.minute).padStart(2, '0') : '23:30'}"></span>
          ${freqBox} ${extraDay}
        </div>
        ${isBk ? `<div style="margin-top:6px;font-size:13px;">保留最近 <input class="input" id="${kind}_keep" type="number" min="1" max="200" style="width:56px;" value="${cfg.keep || 20}"> 份，超出自动清理</div>` : ''}
      </div>
      <div class="form-group" style="flex:1;">
        <label class="form-label">保存目录（可填绝对路径，如 D:\\backups；留空 = 默认 ${kind === 'backup' ? 'backups' : 'reports'} 目录）</label>
        <input class="input" id="${kind}_outDir" placeholder="${kind === 'backup' ? 'backups' : 'reports'}" value="${escapeAttr((cfg && cfg.outDir) || '')}">
        <div style="font-size:11px;color:var(--color-text-dim);margin-top:2px;">当前目录：${escapeHtml(dir || '')}</div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:6px;">
          <button class="btn btn-sm btn-gold" onclick="saveTaskOutDir('${kind}')">&#128190; 仅保存目录</button>
          <button class="btn btn-sm" onclick="openTaskFolder('${kind}')">&#128193; 打开该目录</button>
        </div>
        <div style="font-size:11px;color:var(--color-text-dim);margin-top:4px;">「仅保存目录」只写入上面的路径，不影响启用状态 / 频率 / 时间 / 保留份数等其它设置。</div>
      </div>
    </div>
    ${!isBk ? `
    <div class="form-row" style="margin-top:8px;">
      <div class="form-group" style="flex:1;">
        <label class="form-label" style="display:flex;align-items:center;gap:6px;">
          <input type="checkbox" id="report_emailEnabled" ${cfg && cfg.emailEnabled ? 'checked' : ''} onchange="document.getElementById('report_saveBtn').classList.add('btn-warning')"> 定时把报表通过邮件发给管理员（CSV + HTML 附件）
        </label>
        <input class="input" id="report_emailTo" placeholder="一个或多个收件邮箱，用逗号 / 分号 / 空格分隔，例如 a@x.com, b@y.com" value="${escapeAttr((cfg && cfg.emailTo) || '')}" oninput="updateReportEmailHint()">
        <div id="report_emailToHint" class="field-tip"></div>
        <div style="font-size:11px;color:var(--color-text-dim);margin-top:2px;">需先在「邮件服务(SMTP)」配置并启用才能发送；到点自动把最新报表（CSV + HTML 附件）发给以上所有邮箱。<br><span style="color:var(--color-orange);">注意：邮件推送<b>已开启后</b>，修改收件人或关闭推送都需要先通过超级管理员身份验证（首次开启免验证）。</span></div>
      </div>
    </div>` : ''}
    <div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:8px;">
      <button class="btn btn-primary" id="${kind}_saveBtn" onclick="saveTaskConfig('${kind}')">保存任务设置</button>
      <button class="btn" onclick="runTaskNow('${kind}')">立即${isBk ? '备份' : '生成报表'}</button>
      <button class="btn btn-sm" onclick="refreshTaskPanel('${kind}')">&#8635; 刷新</button>
    </div>
    <div style="margin-top:12px;">
      ${isBk ? `<div style="margin-bottom:8px;"><input type="file" id="restoreBackupFile" accept=".json" style="display:none" onchange="restoreBackup(event)"><button class="btn btn-warning" onclick="document.getElementById('restoreBackupFile').click()">&#128257; 恢复服务器备份（迁移导入）</button></div>` : ''}
      <div class="cp-header"><div style="font-size:14px;font-weight:600;">已生成${isBk ? '备份' : '报表'}文件（${(files || []).length} 个）</div></div>
      <div class="bulk-hint" style="color:var(--color-text-dim);margin-bottom:8px;">${isBk ? '备份' : '报表'}文件已生成在服务器目录，点击下方按钮直接在文件管理器中打开，即可查看 / 复制${isBk ? '或拷贝到新服务器' : ''}。</div>
      <button class="btn btn-primary" onclick="openTaskFolder('${kind}')">&#128193; 打开已生成${isBk ? '备份' : '报表'}文件夹${dir ? `（${escapeHtml(dir)}）` : ''}</button>
    </div>`;
}

async function refreshTaskPanel(kind) {
  const el = document.getElementById(kind + 'Panel');
  if (!el) return;
  if (!isSuperAdminMe()) { el.innerHTML = '<span style="color:var(--color-text-dim);">仅超级管理员可用</span>'; return; }
  try {
    const cfgRes = await adminApi('/api/admin/' + (kind === 'backup' ? 'backup-config' : 'report-config'));
    const filesRes = await adminApi('/api/admin/task-files?kind=' + kind);
    el.innerHTML = taskFormHtml(kind, (cfgRes && cfgRes.config) || {}, (filesRes && filesRes.files) || [], (filesRes && filesRes.dir) || '');
    if (kind === 'report') updateReportEmailHint();
  } catch (e) {
    el.innerHTML = `<span style="color:var(--color-red);">加载失败：${escapeHtml(e.message || e)}</span>`;
  }
}
// 报表收件人输入的实时解析提示：与服务端 parseEmailList 同一口径（逗号 / 分号 / 空格分隔）
function updateReportEmailHint() {
  const el = document.getElementById('report_emailTo');
  const box = document.getElementById('report_emailToHint');
  if (!el || !box) return;
  const re = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  const raw = String(el.value || '').split(/[,;，；\s]+/).map(s => s.trim()).filter(Boolean);
  const seen = {}; const valid = []; const bad = [];
  raw.forEach(s => {
    if (!re.test(s)) { bad.push(s); return; }
    const k = s.toLowerCase();
    if (seen[k]) return;
    seen[k] = 1; valid.push(s);
  });
  if (!raw.length) { box.innerHTML = '未填写收件邮箱（启用邮件推送前需至少填写一个）'; return; }
  let html = `已识别 <b style="color:var(--color-text);">${valid.length}</b> 个收件人`;
  if (valid.length) html += `：${escapeHtml(valid.join('、'))}`;
  if (bad.length) html += `<br><span style="color:var(--color-red);">以下 ${bad.length} 项不是有效邮箱，保存时会被忽略：${escapeHtml(bad.join('、'))}</span>`;
  box.innerHTML = html;
}
function renderTaskPanels() {
  refreshTaskPanel('backup');
  refreshTaskPanel('report');
}

async function openTaskFolder(kind) {
  try {
    const r = await adminApi('/api/admin/open-folder?kind=' + (kind || 'report'));
    showToast('已尝试打开文件夹' + (r && r.dir ? '：' + r.dir : ''), 'success');
  } catch (e) {
    showToast(e.message || '打开文件夹失败', 'error');
  }
}

function readTaskCfg(kind) {
  const t = (id) => document.getElementById(id);
  const timeVal = String((t(kind + '_time') || {}).value || '23:30').split(':');
  const cfg = {
    enabled: !!(t(kind + '_enabled') || {}).checked,
    freq: (t(kind + '_freq') || {}).value || 'daily',
    hour: parseInt(timeVal[0], 10) || 0,
    minute: parseInt(timeVal[1], 10) || 0,
    weekDay: 1, monthDay: 1, month: 1, everyDays: 7,
    outDir: (t(kind + '_outDir') || {}).value || '',
    keep: kind === 'backup' ? (parseInt((t(kind + '_keep') || {}).value, 10) || 20) : undefined,
  };
  const wd = t(kind + '_weekDay'), md = t(kind + '_monthDay'), ed = t(kind + '_everyDays');
  if (cfg.freq === 'weekly' && wd) cfg.weekDay = parseInt(wd.value, 10) || 1;
  if ((cfg.freq === 'monthly' || cfg.freq === 'quarterly' || cfg.freq === 'yearly') && md) cfg.monthDay = parseInt(md.value, 10) || 1;
  if (cfg.freq === 'custom' && ed) cfg.everyDays = parseInt(ed.value, 10) || 7;
  if (kind === 'report') {
    const ee = t('report_emailEnabled'), et = t('report_emailTo');
    cfg.emailEnabled = !!(ee && ee.checked);
    cfg.emailTo = et ? (et.value || '') : '';
  }
  return cfg;
}

async function saveTaskConfig(kind) {
  try {
    // 报表任务的「邮件推送」属敏感配置（已开启后关闭 / 改收件人需超管二次身份验证），
    // 故统一走 adminApiWithSuperAuth：收到 403 needSuperAuth 会自动弹验证并带一次性票据重发一次。
    const res = await adminApiWithSuperAuth(
      '/api/admin/' + (kind === 'backup' ? 'backup-config' : 'report-config'),
      { method: 'POST', body: JSON.stringify({ config: readTaskCfg(kind) }) },
      kind === 'report' ? '修改流水报表邮件推送（收件人 / 开关）' : '修改自动备份任务设置'
    );
    if (res === null) return; // 用户取消了身份验证 → 本次保存作废
    const btn = document.getElementById(kind + '_saveBtn');
    if (btn) btn.classList.remove('btn-warning');
    const n = (res && Array.isArray(res.recipients)) ? res.recipients.length : 0;
    const mailTxt = (kind === 'report' && res && res.config && res.config.emailEnabled)
      ? `（邮件收件人 ${n} 个）` : '';
    showToast((kind === 'backup' ? '自动备份' : '流水报表') + '任务设置已保存' + mailTxt, 'success');
    refreshTaskPanel(kind);
  } catch (e) { showToast(e.message || '保存失败', 'error'); }
}

// 先读取服务器上的完整配置，只覆盖 outDir 再回写，
// 因此不会动到 启用/频率/时间/保留份数/邮件推送 等其它设置，与「保存任务设置」彻底解耦。
async function saveTaskOutDir(kind) {
  try {
    const apiPath = '/api/admin/' + (kind === 'backup' ? 'backup-config' : 'report-config');
    const cur = await adminApi(apiPath);
    const cfg = (cur && cur.config) || {};
    const el = document.getElementById(kind + '_outDir');
    cfg.outDir = el ? String(el.value || '').trim() : '';
    await adminApi(apiPath, { method: 'POST', body: JSON.stringify({ config: cfg }) });
    showToast('保存目录已保存：' + (cfg.outDir || '默认目录'), 'success');
    refreshTaskPanel(kind);
  } catch (e) { showToast(e.message || '保存目录失败', 'error'); }
}

async function runTaskNow(kind) {
  try {
    // 报表以服务器汇总为准：先推送本机本地会员流水镜像，再生成（含本地）
    if (kind === 'report') await syncLocalFlowToServer();
    const r = await adminApi('/api/admin/' + (kind === 'backup' ? 'backup-now' : 'report-now'), { method: 'POST', body: '{}' });
    showToast((kind === 'backup' ? '备份成功：' : '报表已生成：') + (r.name || (r.names ? r.names.csv : '')), 'success');
    if (kind === 'backup' && r.included) showBackupIncluded(r.included);
    refreshTaskPanel(kind);
  } catch (e) { showToast(e.message || '操作失败', 'error'); }
}
// 备份完成后弹「内容清单」，让用户一眼确认是否全量（含充值订单 / 公告素材等）
function fmtBytes(n) {
  if (!n || n < 0) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB']; let i = 0, v = n;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return (i === 0 ? String(v) : v.toFixed(2)) + ' ' + u[i];
}
function showBackupIncluded(inc) {
  if (!inc || !Array.isArray(inc.items)) return;
  const rows = inc.items.map(it => {
    const cnt = (it.count === null || it.count === undefined) ? '' : (it.count + ' 项');
    const sz = it.size ? fmtBytes(it.size) : '';
    return `<div style="display:flex;justify-content:space-between;padding:4px 2px;border-bottom:1px dashed #e4e8f0;gap:12px;"><span>${escapeHtml(it.label)}</span><span style="color:#7b8496;white-space:nowrap;">${cnt}${cnt && sz ? ' · ' : ''}${sz}</span></div>`;
  }).join('');
  showConfirmModal('备份内容清单（已全部包含）',
    `<div style="font-size:13px;line-height:1.7;">本次备份已覆盖以下全部数据，可放心用于服务器迁移：</div>` +
    `<div style="max-height:340px;overflow:auto;margin:8px 0 4px;">${rows}</div>` +
    `<div style="font-weight:600;">合计体积：${escapeHtml(inc.totalHuman || fmtBytes(inc.totalBytes || 0))}</div>`,
    () => {});
}

// 邮件服务(SMTP) 配置面板 =======
// 邮箱服务商预填：选择后自动填 host/port/secure
function onSmtpProviderChange() {
  const sel = document.getElementById('email_provider');
  if (!sel || !sel.value) return;
  const parts = sel.value.split('|');
  const host = parts[1] || '';
  const port = parts[2] || '465';
  const secure = parts[3] === '1';
  const setVal = (id, v) => { const el = document.getElementById(id); if (el && v !== undefined) el.value = v; };
  setVal('email_host', host);
  setVal('email_port', port);
  const sec = document.getElementById('email_secure');
  if (sec) sec.checked = secure;
  showToast('已预填 ' + (sel.options[sel.selectedIndex]?.text || '') + ' 的 SMTP 参数', 'info');
}

// —— 短信验证码服务配置面板（超级管理员）——
// 短信服务商模板（服务端下发）与最近一次配置：用于按所选服务商动态渲染字段
let __smsTemplates = [];
let __smsConfigData = null;

async function loadSmsPanel() {
  const el = document.getElementById('smsPanel');
  if (!el) return;
  if (!isSuperAdminMe()) { el.innerHTML = '<span style="color:var(--color-text-dim);">仅超级管理员可配置</span>'; return; }
  try {
    const res = await adminApi('/api/admin/sms-config');
    const c = (res && res.config) || {};
    __smsTemplates = (res && res.templates) || [];
    __smsConfigData = res || {};
    // 按分组渲染服务商下拉，便于在 10 个服务商之间快速切换
    const groups = {};
    __smsTemplates.forEach(t => { const g = t.group || '其他'; (groups[g] = groups[g] || []).push(t); });
    const provOptions = Object.keys(groups).map(g =>
      `<optgroup label="${escapeAttr(g)}">` + groups[g].map(t =>
        `<option value="${t.key}"${c.provider === t.key ? ' selected' : ''}>${escapeHtml(t.label)}</option>`).join('') + '</optgroup>'
    ).join('');
    const outbox = (res && res.outbox) || [];
    el.innerHTML = `
      <div class="form-row">
        <div class="form-group" style="flex:1.5;">
          <label class="form-label" style="display:flex;align-items:center;gap:6px;">
            <input type="checkbox" id="sms_enabled" ${c.enabled ? 'checked' : ''}> 启用短信验证码服务
        <div class="field-row" style="display:flex;align-items:center;gap:8px;margin:2px 0 10px;">
          <label style="display:flex;align-items:center;gap:6px;font-size:13px;cursor:pointer;">
            <input type="checkbox" id="sms_authEnabled" ${c.authEnabled ? 'checked' : ''}>
            <b>开启「手机验证码登录 / 注册 / 找回密码」</b>
          </label>
          <span class="sms-help" style="margin:0;">开启后选手端（web/小程序）登录页出现「手机验证码」标签、注册页与找回密码出现手机验证码流程，且服务端强制校验；关闭则全部隐藏且不校验。绑定/更换手机号的验证不受此开关限制。模拟模式下即可联调全流程（验证码见「模拟发件箱」）。</span>
        </div>
          </label>
          <label class="form-label">服务商</label>
          <select class="input" id="sms_provider" onchange="onSmsProviderChange()">${provOptions}</select>
          <div id="sms_provider_desc" class="sms-help"></div>
          <div id="sms_fields" class="sms-fields"></div>
        </div>
        <div class="form-group" style="flex:1;">
          <div id="sms_notice" class="sms-help" style="line-height:1.7;"></div>
          <label class="form-label" style="margin-top:8px;">验证码位数</label>
          <input class="input" id="sms_codeLen" type="number" min="4" max="8" value="${c.codeLen || 6}">
          <label class="form-label" style="margin-top:6px;">有效期（秒）</label>
          <input class="input" id="sms_ttlSec" type="number" min="60" max="1800" value="${c.ttlSec || 600}">
          <label class="form-label" style="margin-top:6px;">重发间隔（秒）</label>
          <input class="input" id="sms_resendSec" type="number" min="10" max="600" value="${c.resendSec || 60}">
          <label class="form-label" style="margin-top:6px;">测试手机号</label>
          <input class="input" id="sms_testPhone" type="tel" maxlength="11" placeholder="11 位手机号">
        </div>
      </div>
      <div class="sms-actions">
        <button class="btn btn-primary" onclick="saveSmsConfig()">💾 保存短信配置</button>
        <button class="btn" onclick="sendSmsTest(false)">📤 发送测试</button>
        <button class="btn" onclick="sendSmsTest(true)">🔍 预览请求</button>
        <span class="sms-help" style="margin:0;">密钥仅保存在服务器；留空表示不修改。</span>
      </div>
      <div id="sms_preview" class="sms-preview" style="display:none;"></div>
      ${outbox.length ? `<details style="margin-top:10px;"><summary style="cursor:pointer;font-size:12px;color:var(--color-text-dim);">📨 模拟发件箱（最近 ${outbox.length} 条，仅模拟模式显示）</summary>
        <div style="margin-top:6px;font-size:12px;line-height:1.7;color:var(--color-text-dim);">
          ${outbox.map(x => `<div>· <b style="color:var(--color-text);">${escapeHtml(x.phone)}</b> · 验证码 <b style="color:var(--color-gold);">${escapeHtml(x.code || '—')}</b> · ${escapeHtml(fmtDateTime(x.at))}</div>`).join('')}
        </div></details>` : ''}
    `;
    onSmsProviderChange();
  } catch (e) {
    el.innerHTML = `<span style="color:var(--color-red);">加载失败：${escapeHtml(e.message || e)}</span>`;
  }
}

// 单个服务商字段渲染：密码类不把已保存的密钥写进 HTML（留空 = 保留原值）
function smsFieldHtml(f, val) {
  const id = 'smsg_' + f.key;
  const v = val == null ? '' : String(val);
  const reqMark = f.required ? ' <b style="color:var(--color-red);">*</b>' : '';
  const help = f.help ? `<div class="sms-help">${escapeHtml(f.help)}</div>` : '';
  const label = `<label class="form-label" style="margin-top:6px;">${escapeHtml(f.label)}${reqMark}</label>`;
  if (f.type === 'textarea') {
    return label + `<textarea class="input" id="${id}" rows="2" placeholder="${escapeAttr(f.placeholder || '')}">${escapeHtml(v)}</textarea>` + help;
  }
  const type = f.type === 'password' ? 'password' : (f.type === 'number' ? 'number' : 'text');
  const ph = f.secret && v ? '已保存（留空保持原值）' : (f.placeholder || '');
  const extra = f.type === 'password' ? ' autocomplete="new-password"' : '';
  return label + `<input class="input" id="${id}" type="${type}" placeholder="${escapeAttr(ph)}" value="${f.secret ? '' : escapeAttr(v)}"${extra}>` + help;
}

function onSmsProviderChange() {
  const sel = document.getElementById('sms_provider');
  const box = document.getElementById('sms_fields');
  const desc = document.getElementById('sms_provider_desc');
  const notice = document.getElementById('sms_notice');
  if (!sel || !box) return;
  const t = __smsTemplates.find(x => x.key === sel.value) || { key: sel.value, fields: [], desc: '', label: sel.value };
  const c = (__smsConfigData && __smsConfigData.config) || {};
  const p = c.p || c.fields || {};
  box.innerHTML = (t.fields || []).map(f => smsFieldHtml(f, p[f.key])).join('')
    || '<div class="sms-help">该服务商无需额外参数，可直接保存并测试。</div>';
  if (desc) {
    desc.innerHTML = escapeHtml(t.desc || '')
      + (t.sdk ? ' <b style="color:var(--color-orange);">（SDK 尚未接入：保存后发送会明确提示「尚未接入」，字段可先备好）</b>' : '');
  }
  if (notice) {
    const readyNow = sel.value === c.provider ? !!__smsConfigData.ready : false;
    const missing = (sel.value === c.provider ? (__smsConfigData.missing || []) : []);
    notice.innerHTML = `当前状态：${readyNow
      ? '<b style="color:var(--color-green);">已就绪</b>'
      : '<b style="color:var(--color-orange);">未就绪</b>'}`
      + (missing.length ? `<br>缺少必填项：<b style="color:var(--color-orange);">${escapeHtml(missing.join('、'))}</b>` : '')
      + '<br>未就绪时注册/登录不会强制验证码，绑定与换绑也不要求验证码（与未配置 SMTP 时一致）。';
  }
}

async function saveSmsConfig() {
  const v = id => { const el = document.getElementById(id); return el ? el.value : ''; };
  const ck = id => { const el = document.getElementById(id); return !!(el && el.checked); };
  const provider = v('sms_provider');
  const t = __smsTemplates.find(x => x.key === provider) || { fields: [] };
  const p = {};
  (t.fields || []).forEach(f => { p[f.key] = v('smsg_' + f.key); });
  try {
    const r = await adminApiWithSuperAuth('/api/admin/sms-config', {
      method: 'POST',
      body: JSON.stringify({
        enabled: ck('sms_enabled'), authEnabled: ck('sms_authEnabled'), provider, p,
        codeLen: v('sms_codeLen'), ttlSec: v('sms_ttlSec'), resendSec: v('sms_resendSec'),
      }),
    }, '修改短信验证码服务配置（已开启后关闭或改参数）');
    if (!r) return; // 用户取消身份验证
    if (r.missing && r.missing.length) showToast('已保存；仍有必填项未填写：' + r.missing.join('、'), 'warning');
    else showToast('短信配置已保存' + (r.ready ? '（服务已就绪）' : '（尚未就绪）'), 'success');
    loadSmsPanel();
  } catch (e) { showToast(e.message || '保存失败', 'error'); }
}

// dryRun=true 只回显「将要发出的请求」，不真实发送（便于核对字段是否正确）
async function sendSmsTest(dryRun) {
  const to = ((document.getElementById('sms_testPhone') || {}).value || '').trim();
  if (!/^1\d{10}$/.test(to)) return showToast('请填写 11 位测试手机号', 'warning');
  const box = document.getElementById('sms_preview');
  try {
    const r = await adminApi('/api/admin/sms-test', { method: 'POST', body: JSON.stringify({ to, dryRun: !!dryRun }) });
    if (r.dryRun && r.preview) {
      const pv = r.preview;
      const txt = (pv && typeof pv === 'object' && pv.url)
        ? `服务商：${pv.provider}\n请求方式：${pv.method} ${pv.url}\n请求头：${JSON.stringify(pv.headers, null, 2)}\n请求体：${pv.body}`
        : JSON.stringify(pv, null, 2);
      if (box) { box.style.display = ''; box.textContent = '【发送请求预览 · 未真实发出】\n' + txt; }
      showToast('已生成发送请求预览（未真实发出）', 'success');
      return;
    }
    if (box) box.style.display = 'none';
    showToast(r.info || '测试短信已发送', r.mock ? 'warning' : 'success');
    if (r.mock) loadSmsPanel();
  } catch (e) { showToast(e.message || '发送失败', 'error'); }
}

async function loadEmailPanel() {
  const el = document.getElementById('emailPanel');
  if (!el) return;
  if (!isSuperAdminMe()) { el.innerHTML = '<span style="color:var(--color-text-dim);">仅超级管理员可配置</span>'; return; }
  try {
    const res = await adminApi('/api/admin/email-config');
    const c = (res && res.config) || {};
    const ready = res && res.ready;
    el.innerHTML = `
      <div class="form-row">
        <div class="form-group" style="flex:1.4;">
          <label class="form-label" style="display:flex;align-items:center;gap:6px;">
            <input type="checkbox" id="email_enabled" ${c.enabled ? 'checked' : ''}> 启用邮件发送
          </label>
          <label class="form-label">邮箱服务商（选择后自动预填，可再改）</label>
          <select class="input" id="email_provider" onchange="onSmtpProviderChange()">
            <option value="">— 自定义（手动填写）—</option>
            <option value="qq|smtp.qq.com|465|1">QQ 邮箱（SSL 465，授权码）</option>
            <option value="163|smtp.163.com|465|1">163 邮箱（SSL 465，授权码）</option>
            <option value="126|smtp.126.com|465|1">126 邮箱（SSL 465，授权码）</option>
            <option value="gmail|smtp.gmail.com|465|1">Gmail（SSL 465，需应用专用密码）</option>
            <option value="outlook|smtp.office365.com|587|0">Outlook / Office365（STARTTLS 587）</option>
            <option value="sina|smtp.sina.com|465|1">新浪邮箱（SSL 465）</option>
            <option value="aliyun|smtp.aliyun.com|465|1">阿里云邮箱（SSL 465）</option>
            <option value="yandex|smtp.yandex.com|465|1">Yandex 邮箱（SSL 465）</option>
          </select>
          <label class="form-label" style="margin-top:8px;">SMTP 服务器</label>
          <input class="input" id="email_host" placeholder="如 smtp.qq.com" value="${escapeAttr(c.host || '')}">
          <div style="display:flex;gap:8px;margin-top:6px;">
            <div style="flex:1;">
              <label class="form-label">端口</label>
              <input class="input" id="email_port" type="number" min="1" max="65535" value="${c.port || 465}">
            </div>
            <div style="flex:1;display:flex;align-items:flex-end;gap:6px;">
              <label class="form-label" style="display:flex;align-items:center;gap:6px;padding-bottom:10px;">
                <input type="checkbox" id="email_secure" ${c.secure !== false ? 'checked' : ''}> SSL/TLS
              </label>
            </div>
          </div>
          <label class="form-label" style="margin-top:6px;">发件账号</label>
          <input class="input" id="email_user" placeholder="SMTP 登录账号（通常是邮箱）" value="${escapeAttr(c.user || '')}">
          <label class="form-label" style="margin-top:6px;">授权码 / 密码</label>
          <div class="pw-wrap">
            <input class="input" id="email_pass" type="password" placeholder="留空 = 不修改" autocomplete="new-password" value="${escapeAttr(c.pass || '')}">
            <button type="button" class="pw-eye" onclick="togglePw('email_pass', this)" title="显示/隐藏">&#128065;</button>
          </div>
          <div style="font-size:11px;color:var(--color-text-dim);margin-top:4px;">${c.pass ? '已保存授权码（点眼睛可查看）；留空则保持原值不变' : '尚未配置'}</div>
          <label class="form-label" style="margin-top:6px;">发件人显示（From，留空用账号）</label>
          <input class="input" id="email_from" placeholder="如 智竞俱乐部 <noreply@qq.com>" value="${escapeAttr(c.from || '')}">
          <div style="margin-top:6px;font-size:12px;color:var(--color-text-dim);line-height:1.5;">
            提示：QQ/163/126 需在邮箱网页端开启「客户端授权码」并填入上方授权码；Gmail 需开启两步验证后生成应用专用密码；Outlook/Office365 用账户登录密码即可。
          </div>
        </div>
      </div>
      <div style="margin-top:10px;display:flex;gap:10px;flex-wrap:wrap;align-items:center;">
        <button class="btn btn-primary" onclick="saveEmailConfig()">保存配置</button>
        <button class="btn" onclick="sendEmailTest()">发送测试邮件</button>
        <span style="font-size:13px;${ready ? 'color:#2ecc71;' : 'color:var(--color-text-dim);'}">${ready ? '✓ SMTP 已配置（可发送）' : '○ 尚未配置或不可用'}</span>
      </div>`;
  } catch (e) {
    el.innerHTML = `<span style="color:var(--color-red);">加载失败：${escapeHtml(e.message || e)}</span>`;
  }
}

// 密码框小眼睛：切换明文/掩码显示；👁 表示可点开查看，🙈 表示当前为明文（点回掩码）
function togglePw(id, btn) {
  const el = document.getElementById(id);
  if (!el) return;
  if (el.type === 'password') { el.type = 'text'; if (btn) btn.textContent = '\u{1F648}'; }
  else { el.type = 'password'; if (btn) btn.textContent = '\u{1F441}'; }
}

async function saveEmailConfig() {
  const g = (id) => document.getElementById(id);
  try {
    const r = await adminApiWithSuperAuth('/api/admin/email-config', {
      method: 'POST',
      body: JSON.stringify({
        enabled: !!(g('email_enabled') || {}).checked,
        host: (g('email_host') || {}).value || '',
        port: parseInt((g('email_port') || {}).value, 10) || 465,
        secure: !!(g('email_secure') || {}).checked,
        user: (g('email_user') || {}).value || '',
        pass: (g('email_pass') || {}).value || '',
        from: (g('email_from') || {}).value || '',
      }),
    }, '修改邮件服务（SMTP）配置（已开启后关闭或改参数）');
    if (!r) return; // 用户取消身份验证
    showToast('邮件服务配置已保存', 'success');
    loadEmailPanel();
  } catch (e) { showToast(e.message || '保存失败', 'error'); }
}

async function sendEmailTest() {
  try {
    const to = prompt('请输入接收测试邮件的邮箱：');
    if (!to) return;
    showToast('正在发送测试邮件…', 'info');
    const r = await adminApi('/api/admin/email-test', { method: 'POST', body: JSON.stringify({ to }) });
    showToast(r.info || '测试邮件已发送', 'success');
  } catch (e) { showToast(e.message || '发送失败', 'error'); }
}

// 订阅邮件（用户周/月报）配置面板 =======
async function loadNotifyPanel() {
  const el = document.getElementById('notifyPanel');
  if (!el) return;
  if (!isSuperAdminMe()) { el.innerHTML = '<span style="color:var(--color-text-dim);">仅超级管理员可配置</span>'; return; }
  try {
    const res = await adminApi('/api/admin/notify-config');
    const c = (res && res.config) || {};
    el.innerHTML = `
      <div class="form-row">
        <div class="form-group" style="flex:1;">
          <label class="form-label" style="display:flex;align-items:center;gap:6px;">
            <input type="checkbox" id="notify_enabled" ${c.enabled ? 'checked' : ''}> 启用订阅邮件（用户周/月报摘要）
          </label>
          <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:6px;">
            <select class="input" id="notify_freq" style="width:110px;">${taskFreqOptions(c)}</select>
            <span style="font-size:13px;">时间 <input class="input" id="notify_time" type="time" style="width:110px;" value="${c ? String(c.hour).padStart(2, '0') + ':' + String(c.minute).padStart(2, '0') : '09:00'}"></span>
          </div>
          <div style="font-size:11px;color:var(--color-text-dim);margin-top:6px;">开启后，已在「会员管理」设置订阅频率的用户将按以上频率自动收到账户摘要。需在「邮件服务(SMTP)」已启用。</div>
        </div>
      </div>
      <div style="margin-top:8px;display:flex;gap:10px;flex-wrap:wrap;">
        <button class="btn btn-primary" onclick="saveNotifyConfig()">保存订阅设置</button>
        <button class="btn btn-sm" onclick="loadNotifyPanel()">&#8635; 刷新</button>
      </div>`;
  } catch (e) {
    el.innerHTML = `<span style="color:var(--color-red);">加载失败：${escapeHtml(e.message || e)}</span>`;
  }
}

async function saveNotifyConfig() {
  const g = (id) => document.getElementById(id);
  try {
    const timeVal = String((g('notify_time') || {}).value || '09:00').split(':');
    await adminApi('/api/admin/notify-config', {
      method: 'POST',
      body: JSON.stringify({
        enabled: !!(g('notify_enabled') || {}).checked,
        freq: (g('notify_freq') || {}).value || 'weekly',
        hour: parseInt(timeVal[0], 10) || 9,
        minute: parseInt(timeVal[1], 10) || 0,
      }),
    });
    showToast('订阅邮件设置已保存', 'success');
    loadNotifyPanel();
  } catch (e) { showToast(e.message || '保存失败', 'error'); }
}

// 为指定用户设置邮箱通知偏好（会员管理调用）
async function saveUserEmailSettings(userId, balanceConsume, subscribeFreq) {
  try {
    await adminApi('/api/admin/user-email-settings', {
      method: 'POST',
      body: JSON.stringify({ userId, balanceConsume, subscribeFreq }),
    });
    showToast('已更新该用户邮箱通知设置', 'success');
    return true;
  } catch (e) { showToast(e.message || '保存失败', 'error'); return false; }
}

// 打开会员邮箱通知设置弹窗
async function showMemberEmailModal(userId) {
  const u = (window.__serverUsers || []).find(x => x.id === userId);
  if (!u) return showToast('用户不存在', 'error');
  const en = u.emailNotify || { balanceConsume: false, subscribeFreq: 'none' };
  const verified = u.emailVerified;
  if (!verified) return showToast('该用户邮箱未验证，无法设置邮件通知', 'warning');
  showModal('邮箱通知 · ' + (u.nickname || ''), `
    <div style="margin-bottom:10px;font-size:13px;color:var(--color-text-dim);">邮箱：${escapeHtml(u.email || '')} <span style="color:#2ecc71;">✓ 已验证</span></div>
    <div class="form-group checkbox-row" style="margin-bottom:10px;">
      <label class="switch-label"><input type="checkbox" id="memail_balance" ${en.balanceConsume ? 'checked' : ''}> <span>余额消费时发送邮件通知</span></label>
    </div>
    <div class="form-group">
      <label class="form-label">订阅账户摘要</label>
      <select class="input" id="memail_freq">
        <option value="none" ${en.subscribeFreq === 'none' ? 'selected' : ''}>不订阅</option>
        <option value="weekly" ${en.subscribeFreq === 'weekly' ? 'selected' : ''}>每周一封</option>
        <option value="monthly" ${en.subscribeFreq === 'monthly' ? 'selected' : ''}>每月一封</option>
      </select>
    </div>
  `, `
    <button class="btn" onclick="closeModal()">取消</button>
    <button class="btn btn-primary" onclick="confirmMemberEmail('${escapeAttr(userId)}')">保存</button>
  `);
}

async function confirmMemberEmail(userId) {
  const balanceConsume = document.getElementById('memail_balance').checked;
  const subscribeFreq = document.getElementById('memail_freq').value;
  const ok = await saveUserEmailSettings(userId, balanceConsume, subscribeFreq);
  if (ok) { closeModal(); if (typeof renderMemberManagement === 'function') renderMemberManagement(document.getElementById('headerActions'), document.getElementById('mainBody')); }
}

// 带鉴权头下载（服务端二进制文件）
// 恢复备份期间的全屏进度层（服务端"先应答 → 后台分片落盘"，前端据此显示真实进度）
function showRestoreOverlay(text) {
  hideRestoreOverlay();
  const ov = document.createElement('div');
  ov.id = 'restoreOverlay';
  ov.style.cssText = 'position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,.62);display:flex;align-items:center;justify-content:center;';
  ov.innerHTML = '<div style="background:var(--color-bg-2,#1e2330);border:1px solid var(--color-border,#333);border-radius:14px;padding:26px 34px;text-align:center;min-width:300px;">'
    + '<div style="font-size:15px;font-weight:800;margin-bottom:8px;">📥 正在恢复服务器备份</div>'
    + '<div id="restoreOverlayText" style="font-size:12px;color:var(--color-text-dim,#9aa4b0);">' + escapeHtml(text || '') + '</div>'
    + '<div style="margin-top:12px;font-size:11px;color:var(--color-text-dim,#9aa4b0);">写入完成后页面会自动刷新并要求重新登录</div>'
    + '</div>';
  document.body.appendChild(ov);
}
function hideRestoreOverlay() {
  const ov = document.getElementById('restoreOverlay');
  if (ov) ov.remove();
}
// 轮询恢复进度：running=false 即写完；401 说明备份里的 API Key 已生效（刷新页面即可拿新 Key）
async function waitRestoreDone() {
  const setText = (t) => { const el = document.getElementById('restoreOverlayText'); if (el) el.textContent = t; };
  for (let i = 0; i < 150; i++) {
    await new Promise(r => setTimeout(r, 800));
    try {
      const s = await adminApi('/api/admin/restore-status');
      if (s && s.running) { setText('正在写入数据…（已等待 ' + (i + 1) + ' 秒）'); continue; }
      if (s && s.error) throw new Error('写入数据失败：' + s.error);
      return 'done';
    } catch (e) {
      if (e && (e.status === 401 || e.status === 403)) return 'done'; // API Key 已更换 → 刷新页面取新 Key
      if (i < 2) continue; // 前几次容忍网络抖动
      throw e;
    }
  }
  return 'timeout';
}

// 一键恢复（迁移导入：选择备份文件 → 确认 → POST /api/admin/restore）
function restoreBackup(event) {
  const file = event.target.files && event.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = (e) => {
    try {
      const parsed = JSON.parse(e.target.result);
      if (!Array.isArray(parsed.users) || !Array.isArray(parsed.tournaments)) {
        return showToast('备份文件格式不正确', 'error');
      }
      const roCount = Array.isArray(parsed.rechargeOrders) ? parsed.rechargeOrders.length : 0;
      const binCount = Array.isArray(parsed.binaryFiles) ? parsed.binaryFiles.length : 0;
      const extraCount = parsed.extraFiles ? Object.keys(parsed.extraFiles).length : 0;
      showConfirmModal('恢复服务器备份',
        `将用备份内容<b>覆盖服务器全部数据</b>（${parsed.users.length} 名用户 / ${parsed.tournaments.length} 场比赛镜像 / 管理员 / 历史成绩 / 操作记录 / 配置` +
        (roCount ? ` / 充值订单 ${roCount} 笔` : '') + (binCount ? ` / 公告素材 ${binCount} 个` : '') + (extraCount ? ` / 其它数据文件 ${extraCount} 个` : '') + '）。' +
        ' 当前登录的管理员会保持登录，其他管理员需重新登录。确定继续吗？', async () => {
          __restoreInFlight = true; // 期间 401 不清登录态（备份里的新 API Key 生效导致，刷新即恢复）
          try {
            const r = await adminApi('/api/admin/restore', { method: 'POST', body: JSON.stringify({ backup: parsed }) });
            const rs = (r && r.restored) || {};
            // 服务端「先应答、后台分片落盘」：这里守着进度，写完再刷新，
            // 避免旧行为里「前端等大文件写完 → 请求超时 → 显示无法连接服务器」。
            showRestoreOverlay('正在写入数据，请勿关闭页面…');
            const okDone = await waitRestoreDone();
            hideRestoreOverlay();
            const parts = [`${r.users} 名用户`];
            if (rs.rechargeOrders) parts.push(`充值订单 ${rs.rechargeOrders} 笔`);
            if (rs.binaryFiles) parts.push(`公告素材 ${rs.binaryFiles} 个`);
            if (rs.extraFiles) parts.push(`其它文件 ${rs.extraFiles} 个`);
            showToast(okDone === 'timeout' ? '数据已导入，仍在后台写入，请稍后刷新检查' : `恢复成功（${parts.join(' / ')}）`, okDone === 'timeout' ? 'warning' : 'success');
            // 保留当前管理员登录态（服务端已把操作者并入管理员表）；刷新只为拿到新数据与新 API Key
            setTimeout(() => safeReload('恢复备份'), 1200);
          } catch (err) {
            hideRestoreOverlay();
            __restoreInFlight = false;
            const msg = err && err.message;
            showToast(/failed to fetch|networkerror|load failed/i.test(msg || '') ? '网络请求失败：服务器中断或备份文件过大，请重试（若持续失败请联系管理员）' : (msg || '恢复失败'), 'error');
          }
        });
    } catch (err) { showToast('备份文件解析失败', 'error'); }
  };
  reader.readAsText(file);
  event.target.value = '';
}

// 数据导入导出 =======
// 本机数据（浏览器 localStorage：比赛 / 会员 / 流水 / 设置）的导出、导入、清空均属敏感操作，
// 与「清空业务数据」同级别：必须先通过超级管理员身份验证（邮箱或手机验证码）才可执行。
async function exportData() {
  if (!isSuperAdminMe()) { showToast('仅超级管理员可导出本机数据', 'warning'); return; }
  try { await requireSuperAuth('导出本机数据（离线兜底）'); } catch (e) { return; }
  const data = {
    tournaments: Store.getAllTournaments(),
    members: Store.getMembers(),
    transactions: Store.getTransactions(),
    activeTournamentId: Store.getActiveTournamentId(),
    settings: Store.getSettings(),
    exportDate: new Date().toISOString(),
  };
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `poker_data_${new Date().toISOString().slice(0,10)}.json`;
  a.click();
  URL.revokeObjectURL(url);
  logLocalOp('export_local_data', `导出本机数据（比赛 ${(data.tournaments || []).length} / 会员 ${(data.members || []).length} / 流水 ${(data.transactions || []).length}）`, '');
  showToast('数据已导出', 'success');
}

async function importData(event) {
  const file = event.target.files[0];
  if (!file) return;
  let data = null;
  try {
    data = JSON.parse(await file.text());
  } catch (err) {
    showToast('导入失败：文件格式错误', 'error');
    event.target.value = '';
    return;
  }
  event.target.value = '';
  if (!isSuperAdminMe()) { showToast('仅超级管理员可导入本机数据', 'warning'); return; }
  try { await requireSuperAuth('导入本机数据（将覆盖本机比赛 / 会员 / 流水）'); } catch (e) { return; }
  try {
    if (data.tournaments) localStorage.setItem('poker_tournament_data', JSON.stringify(data.tournaments));
    if (data.members) localStorage.setItem('poker_members', JSON.stringify(data.members));
    if (data.transactions) localStorage.setItem('poker_transactions', JSON.stringify(data.transactions));
    if (data.activeTournamentId) localStorage.setItem('poker_active_tournament', data.activeTournamentId);
    if (data.settings) localStorage.setItem('poker_settings', JSON.stringify(data.settings));
    logLocalOp('import_local_data', `导入本机数据（比赛 ${(data.tournaments || []).length} / 会员 ${(data.members || []).length} / 流水 ${(data.transactions || []).length}）`, '');
    showToast('数据导入成功', 'success');
    setTimeout(() => safeReload('数据变更'), 1000);
  } catch (err) {
    showToast('导入失败：' + (err.message || '写入异常'), 'error');
  }
}

async function confirmClearData() {
  if (!isSuperAdminMe()) { showToast('仅超级管理员可清空本机数据', 'warning'); return; }
  showConfirmModal('清空数据', '将删除所有比赛、会员、流水数据，无法恢复！确定要清空吗？', async () => {
    try { await requireSuperAuth('清空本机数据（不可恢复）'); } catch (e) { return; }
    localStorage.removeItem('poker_tournament_data');
    localStorage.removeItem('poker_active_tournament');
    localStorage.removeItem('poker_members');
    localStorage.removeItem('poker_transactions');
    logLocalOp('clear_local_data', '清空本机数据（比赛 / 会员 / 流水）', '');
    showToast('数据已清空', 'success');
    setTimeout(() => safeReload('数据变更'), 1000);
  });
}

// 投屏 =======
function openScreenFullscreen(id) {
  const url = id ? `screen.html?id=${id}` : 'screen.html';
  window.open(url, '_blank', 'fullscreen=yes');
}

// 声音提醒 =======
function playSound(type) {
  const settings = Store.getSettings();
  if (settings.soundEnabled === false) return;
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain);
    gain.connect(ctx.destination);
    if (type === 'level_up') {
      osc.frequency.value = 880;
      gain.gain.setValueAtTime(0.15, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.3);
      osc.start();
      osc.stop(ctx.currentTime + 0.3);
    } else if (type === 'beep') {
      osc.frequency.value = 660;
      gain.gain.setValueAtTime(0.1, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.15);
      osc.start();
      osc.stop(ctx.currentTime + 0.15);
    }
  } catch(e) {}
}

// 辅助函数 =======
function getStatusBadge(status) {
  const map = {
    pending: '<span class="badge badge-pending">待开始</span>',
    running: '<span class="badge badge-running">进行中</span>',
    paused: '<span class="badge badge-paused">已暂停</span>',
    finished: '<span class="badge badge-finished">已结束</span>',
  };
  return map[status] || '';
}

function statCard(label, value, colorClass) {
  return `<div class="stat-card"><div class="sc-label">${label}</div><div class="sc-value ${colorClass}">${value}</div></div>`;
}

function emptyTournamentHtml() {
  return `
    <div class="empty-state">
      <div class="icon">&#127183;</div>
      <div class="title">未选中比赛</div>
      <div style="margin-bottom: 16px;">请先在赛事总览中选择或创建比赛</div>
      <button class="btn btn-primary" onclick="navigateTo('dashboard')">前往赛事总览</button>
    </div>`;
}

function formatTime(seconds) {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

// 统一流水时间格式化（本地时区，yyyy-MM-dd HH:mm:ss）：屏显与 CSV 导出必须同走此函数，否则时区差 8 小时
function fmtDateTime(iso) {
  const d = iso ? new Date(iso) : null;
  if (!d || isNaN(d.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

// 弹窗内的加载态（紧凑，避免弹窗被骨架屏撑高）。
// ⚠️ 曾因 admin.js 漏定义这个函数，选手档案「查看比赛详情」一点就抛 ReferenceError，
//    且调用点在 try 之外 → 异常被吞、页面毫无反应，用户侧就是「无法查看详情」。
function loadingInlineHtml(text) {
  return `<div style="text-align:center;padding:22px 8px;color:var(--color-text-dim);font-size:13px;">
      <span class="pp-spinner"></span>
      <div style="margin-top:10px;letter-spacing:.1em;">${escapeHtml(text || '正在加载')}</div>
    </div>`;
}

function formatDuration(seconds) {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (h > 0) return `${h}小时${m}分`;
  return `${m}分钟`;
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

function escapeHtml(str) {
  if (!str) return '';
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

function escapeAttr(str) {
  if (!str) return '';
  return String(str).replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// 后台表格内的圆形头像（图片 dataURL / emoji / 昵称首字回退）——用于比赛详情 / 历史名次表
function adminAvatarHtml(avatar, name, size) {
  const px = size || 24;
  const base = `display:inline-flex;width:${px}px;height:${px}px;border-radius:50%;align-items:center;justify-content:center;vertical-align:middle;margin-right:6px;`;
  if (avatar && /^data:image\//.test(avatar)) {
    return `<img src="${avatar}" alt="" style="width:${px}px;height:${px}px;border-radius:50%;object-fit:cover;vertical-align:middle;margin-right:6px;">`;
  }
  if (avatar && String(avatar).length <= 20) {
    return `<span style="${base}background:linear-gradient(135deg,#7c5cff,#4dd0ff);color:#06111f;font-size:${Math.round(px * 0.5)}px;">${escapeHtml(avatar)}</span>`;
  }
  const initial = String(name || '?').trim().charAt(0) || '?';
  return `<span style="${base}background:linear-gradient(135deg,#7c5cff,#4dd0ff);color:#06111f;font-size:${Math.round(px * 0.5)}px;font-weight:700;">${escapeHtml(initial)}</span>`;
}

// 弹窗系统 =======
// 兼容两种调用：showModal({title, body, footer}) 与旧式 showModal(title, body, footer)
function showModal(titleOrObj, body, footer, onClose) {
  let title, modalBody, modalFooter, modalOnClose, modalSize;
  if (titleOrObj && typeof titleOrObj === 'object') {
    title = titleOrObj.title;
    modalBody = titleOrObj.body;
    modalFooter = titleOrObj.footer;
    modalOnClose = titleOrObj.onClose;
    modalSize = titleOrObj.size;
  } else {
    title = titleOrObj;
    modalBody = body;
    modalFooter = footer;
    modalOnClose = onClose;
  }
  const sizeCls = modalSize === 'lg' ? ' modal-lg' : (modalSize === 'sm' ? ' modal-sm' : (modalSize === 'pp' ? ' modal-pp' : ''));
  const container = document.getElementById('modalContainer');
  container.innerHTML = `
    <div class="modal-overlay" id="modalOverlay">
      <div class="modal${sizeCls}">
        <div class="modal-header">
          <h2>${title}</h2>
          <button class="modal-close" onclick="closeModal()">&times;</button>
        </div>
        <div class="modal-body">${modalBody}</div>
        ${modalFooter ? `<div class="modal-footer">${modalFooter}</div>` : ''}
      </div>
    </div>
  `;
  document.getElementById('modalOverlay').addEventListener('click', (e) => {
    if (e.target.id === 'modalOverlay') closeModal();
  });
}

function closeModal() {
  document.getElementById('modalContainer').innerHTML = '';
}

function showConfirmModal(title, message, onConfirm) {
  showModal({
    title,
    body: `<p style="font-size: 15px; line-height: 1.6;">${message}</p>`,
    footer: `
      <button class="btn" onclick="closeModal()">取消</button>
      <button class="btn btn-danger" id="confirmBtn">确认</button>
    `,
  });
  document.getElementById('confirmBtn').addEventListener('click', () => {
    closeModal();
    onConfirm();
  });
}

function showToast(message, type = 'info') {
  const container = document.getElementById('toast-container');
  const toast = document.createElement('div');
  toast.className = `toast toast-${type}`;
  toast.textContent = message;
  container.appendChild(toast);
  setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transform = 'translateX(100px)';
    toast.style.transition = 'all 0.3s';
    setTimeout(() => toast.remove(), 300);
  }, 3000);
}
