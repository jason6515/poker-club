/**
 * 大屏展示逻辑
 * 实时显示比赛信息、盲注主视觉（居中）、倒计时、选手排名、奖励圈
 * 支持：自动升级盲注、休息倒计时、声音提醒、暂停/结束醒目提示、
 *       局域网多设备数据同步、比赛删除后的空状态处理
 */

let screenTournamentId = null;
let screenTimer = null;
let clockTimer = null;

// 历史赛事总览：当前浏览的比赛 ID（非活跃比赛时为历史比赛）
let browsingHistoryId = null;

// URL 固定比赛：通过 ?id=xxx 打开大屏时锁定该比赛，避免被同步消息切走
let urlPinnedId = null;

// 赛事类型中文标签（大屏顶部 eyebrow 使用）
const TOURNAMENT_TYPE_LABELS = {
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

// 读取大屏 URL 参数
function getScreenUrlId() {
  try {
    return new URLSearchParams(location.search).get('id');
  } catch (e) { return null; }
}

// 历史赛事分组展开/收起状态（localStorage 持久化：dateKey → 是否收起）
const SCREEN_GROUP_KEY = 'poker_screen_group_state';
function getScreenGroupState() {
  try { return JSON.parse(localStorage.getItem(SCREEN_GROUP_KEY) || '{}'); } catch (e) { return {}; }
}
function toggleScreenGroup(dateKey) {
  const body = document.getElementById('hoBody_' + dateKey);
  if (!body) return;
  const collapsed = body.style.display === 'none';
  const state = getScreenGroupState();
  state[dateKey] = !collapsed; // 记录用户显式选择的收起状态
  localStorage.setItem(SCREEN_GROUP_KEY, JSON.stringify(state));
  body.style.display = collapsed ? '' : 'none';
  const arrow = document.getElementById('hoArrow_' + dateKey);
  if (arrow) arrow.textContent = collapsed ? '▾' : '▸';
}

// 历史赛事日期分组键（与管理端 renderDashboard 一致：优先开赛日期，其次创建日期）
function screenDateKey(t) {
  const src = (t.startTime && !isNaN(new Date(t.startTime).getTime())) ? new Date(t.startTime) : new Date(t.createdAt);
  if (isNaN(src.getTime())) return '未知日期';
  const pad = n => String(n).padStart(2, '0');
  return `${src.getFullYear()}-${pad(src.getMonth() + 1)}-${pad(src.getDate())}`;
}

// 渲染历史赛事总览（无活跃比赛时展示，按日期分组可展开/收起）
function renderHistoryOverview() {
  const overview = document.getElementById('historyOverview');
  const groupsEl = document.getElementById('historyGroups');
  if (!overview || !groupsEl) return;
  const tournaments = Store.getAllTournaments();
  if (!tournaments.length) {
    overview.style.display = 'none';
    return;
  }
  overview.style.display = '';
  const groups = new Map();
  for (const t of tournaments) {
    const key = screenDateKey(t);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(t);
  }
  const sortedKeys = [...groups.keys()].sort((a, b) => (b === '未知日期' ? -1 : a === '未知日期' ? 1 : b.localeCompare(a)));

  // 默认：含进行中/未开始的组 + 最近一组展开，其余历史已结束组收起；用户手动点过则以用户状态为准
  const nowTs = Date.now();
  const keysWithLive = new Set(sortedKeys.filter(k =>
    groups.get(k).some(t => t.status === 'pending' || t.status === 'running' || t.status === 'paused')
  ));
  const state = getScreenGroupState();

  const cardHtml = (t) => {
    const stats = Store.getTournamentStats(t.id);
    const statusMap = { pending: '待开始', running: '进行中', paused: '已暂停', finished: '已结束' };
    const badge = `<span class="ho-badge ho-${t.status}">${statusMap[t.status] || t.status}</span>`;
    const playerCount = stats ? stats.totalPlayers : (t.players || []).length;
    let extra = `&#128101; ${playerCount} 人`;
    if (t.status === 'finished') {
      const champ = getChampion(t);
      if (champ) extra += ` ｜ &#127942; 冠军 ${escapeHtml(champ.name)}`;
    }
    return `
      <div class="ho-card" onclick="screenShowTournament('${t.id}')">
        <div class="ho-name">${escapeHtml(t.name)}</div>
        <div class="ho-meta">${badge} <span>${extra}</span></div>
      </div>`;
  };

  let html = '';
  sortedKeys.forEach((key, idx) => {
    const list = groups.get(key);
    const liveCount = list.filter(t => t.status === 'pending' || t.status === 'running' || t.status === 'paused').length;
    const doneCount = list.length - liveCount;
    const hasExplicit = Object.prototype.hasOwnProperty.call(state, key);
    const collapsed = hasExplicit
      ? state[key]
      : (keysWithLive.size > 0 && !keysWithLive.has(key) && idx > 0);
    const label = key === '未知日期' ? '未知日期' : (() => {
      const d = new Date(key + 'T00:00:00');
      const week = ['日', '一', '二', '三', '四', '五', '六'][d.getDay()];
      return `${key}（周${week}）`;
    })();
    html += `
      <div class="ho-group">
        <div class="ho-group-header" onclick="toggleScreenGroup('${key}')">
          <span class="ho-arrow" id="hoArrow_${key}">${collapsed ? '▸' : '▾'}</span>
          <span class="ho-date">${label}</span>
          <span class="ho-count">共 ${list.length} 场${liveCount > 0 ? ` · 进行中/待开始 ${liveCount}` : ''}${doneCount > 0 ? ` · 已结束 ${doneCount}` : ''}</span>
        </div>
        <div class="ho-group-body" id="hoBody_${key}" style="${collapsed ? 'display:none;' : ''}">
          ${list.map(cardHtml).join('')}
        </div>
      </div>`;
  });
  groupsEl.innerHTML = html;
}

// 大屏展示指定比赛（历史总览点击：可查看任意历史比赛，含已结束结果页）
function screenShowTournament(id) {
  const t = Store.getTournament(id);
  if (!t) return;
  browsingHistoryId = id;
  screenTournamentId = id;
  renderScreen();
}

// 返回赛事总览（退出历史比赛浏览：回到活跃比赛或总览空态）
function screenShowOverview() {
  browsingHistoryId = null;
  urlPinnedId = null;
  const activeId = Store.getActiveTournamentId();
  if (activeId && Store.getTournament(activeId)) {
    screenTournamentId = activeId;
  } else {
    screenTournamentId = null;
  }
  renderScreen();
}

// 解析当前大屏应展示的比赛：历史浏览 > URL 固定 > 活跃比赛
function getScreenTargetId() {
  if (browsingHistoryId && Store.getTournament(browsingHistoryId)) return browsingHistoryId;
  if (urlPinnedId && Store.getTournament(urlPinnedId)) return urlPinnedId;
  const activeId = Store.getActiveTournamentId();
  if (activeId && Store.getTournament(activeId)) return activeId;
  return null;
}

// 自动升级防重复触发（与大屏端自身状态比较）
let lastAutoAdvanceLevel = -1;
let lastAutoAdvanceBreak = false;
let lastDingSecond = -1;

// DOM 重渲染优化：排名/奖池只在数据变化时重建
let lastRankingSignature = '';
let lastPayoutSignature = '';

// 服务器配置同步到本地（管理端保存设置后立即生效；clubName 为空时不覆盖本地）
function applyServerConfig(cfg) {
  if (!cfg || typeof cfg !== 'object') return;
  const s = Store.getSettings();
  const merged = { ...s };
  if (cfg.clubName) merged.clubName = cfg.clubName;
  if (cfg.ticketPrice && cfg.ticketPrice > 0) merged.ticketPrice = cfg.ticketPrice;
  if (cfg.soundType) merged.soundType = cfg.soundType;
  Store.saveSettings(merged);
  const clubEl = document.getElementById('screenClubName');
  if (clubEl) clubEl.textContent = merged.clubName || '智竞俱乐部';
}

// 初始化 =======
document.addEventListener('DOMContentLoaded', () => {
  const settings = Store.getSettings();
  document.getElementById('screenClubName').textContent = settings.clubName || '智竞俱乐部';

  // 从服务器拉取一次配置（俱乐部名称等），与管理端设置对齐
  const cfgHeaders = {};
  if (typeof window !== 'undefined' && window.__POKER_API_KEY__) cfgHeaders['X-API-Key'] = window.__POKER_API_KEY__;
  fetch('/api/config', { headers: cfgHeaders }).then(r => r.json()).then(d => {
    if (d && d.ok) applyServerConfig(d);
  }).catch(() => { /* 非 HTTP 环境（file:// 预览）忽略 */ });

  // 监听同步消息
  SyncManager.onMessage((msg) => {
    if (msg.type === 'config_updated') {
      // 管理端保存设置（门票价格/俱乐部名）→ 立即刷新
      applyServerConfig(msg.config);
      renderScreen();
    } else if (msg.type === 'tournament_changed' || msg.type === 'data_updated') {
      // 应用远程数据（局域网多设备同步的核心：携带完整数据）
      if (msg.data) {
        Store.applyRemoteData(msg.data);
      }
      if (msg.tournamentId && !urlPinnedId) {
        // 管理端选中比赛 → 退出历史浏览回到该比赛（URL 固定模式除外）
        browsingHistoryId = null;
        screenTournamentId = msg.tournamentId;
        Store.setActiveTournament(msg.tournamentId);
      } else if (msg.type === 'tournament_changed') {
        // 比赛被删除（无 tournamentId），请求完整状态
        SyncManager.requestState();
      }
      renderScreen();
    } else if (msg.type === 'state_snapshot') {
      // 收到完整状态快照（重连 / 新设备加入时）
      Store.applyStateSnapshot(msg.tournaments, msg.activeId, msg.members);
      // 若正在浏览某场历史 / URL 固定比赛且该比赛快照中仍存在，则保持浏览状态；
      // 仅当浏览对象已被删除时才退出浏览
      const keepHistory = browsingHistoryId && Store.getTournament(browsingHistoryId);
      const keepPinned = urlPinnedId && Store.getTournament(urlPinnedId);
      if ((browsingHistoryId || urlPinnedId) && !keepHistory && !keepPinned) {
        browsingHistoryId = null;
        urlPinnedId = null;
        screenTournamentId = Store.getActiveTournamentId();
      }
      renderScreen();
    } else if (msg.type === 'tournament_deleted') {
      // 比赛被删除：移除本地数据并刷新
      Store.deleteTournament(msg.id);
      if (screenTournamentId === msg.id || browsingHistoryId === msg.id || urlPinnedId === msg.id) {
        browsingHistoryId = null;
        urlPinnedId = null;
        screenTournamentId = Store.getActiveTournamentId();
      }
      renderScreen();
    } else if (msg.type === 'request_state') {
      // 其他设备请求状态，本机有数据则回复（携带完整快照含会员数据）
      const tournaments = Store.getAllTournaments();
      if (tournaments.length > 0) {
        SyncManager.broadcast(Store.getStateSnapshot());
      }
    } else if (msg.type === 'ws_connected') {
      // 重新连接后请求最新数据
      SyncManager.requestState();
    }
  });

  // 加载比赛：URL ?id= 优先，其次活跃比赛；固定模式不设 browsingHistoryId；先锁 id，等 state_snapshot 再渲染
  const urlId = getScreenUrlId();
  if (urlId) {
    urlPinnedId = urlId;
    screenTournamentId = urlId;
    browsingHistoryId = null;
  } else {
    urlPinnedId = null;
    const activeId = Store.getActiveTournamentId();
    if (activeId) {
      screenTournamentId = activeId;
    }
  }

  renderScreen();

  // 全屏按钮始终可见：点击时若浏览器不支持则弹 toast（不静默失败）
  const fsBtn = document.getElementById('fullscreenBtn');
  if (fsBtn) fsBtn.classList.remove('hidden');

  // 小屏自动缩放：首屏 + 多档兜底（DOM 异步布局 / 异步加载的排名奖励列表可能改变高度）
  fitScreenScale();
  setTimeout(fitScreenScale, 200);
  setTimeout(fitScreenScale, 500);
  window.addEventListener('resize', scheduleFitScreenScale);
  window.addEventListener('orientationchange', () => {
    // iOS 旋转后尺寸分多帧更新，多次兜底
    setTimeout(fitScreenScale, 60);
    setTimeout(fitScreenScale, 250);
  });

  // 时钟
  updateClock();
  clockTimer = setInterval(updateClock, 1000);

  // 大屏刷新定时器：每秒刷新 + 自动升级检测
  screenTimer = setInterval(() => {
    checkAutoAdvance();
    renderScreenData();
  }, 1000);

  // 自动连接同步（留空地址自动跟随当前页面，保证局域网打开也能连上本机服务）
  if (settings.autoSync) {
    const effective = (typeof Store.deriveSyncServer === 'function') ? Store.deriveSyncServer(settings.syncServer) : settings.syncServer;
    SyncManager.connectWS(effective);
  }
});

// 自动升级（管理端未开启时大屏兜底，防止比赛停摆） =======
function checkAutoAdvance() {
  const t = Store.getActiveTournament();
  if (!t || t.status !== 'running') {
    lastAutoAdvanceLevel = -1;
    lastAutoAdvanceBreak = false;
    lastDingSecond = -1;
    return;
  }

  const remaining = Store.getRemainingTime(t.id);
  if (remaining <= 0) {
    // 检查是否已经处理过（避免与其它端重复触发）
    const breakChanged = t.isOnBreak !== lastAutoAdvanceBreak;
    const levelChanged = t.currentLevel !== lastAutoAdvanceLevel;
    if (!breakChanged && !levelChanged) {
      const wasBreak = t.isOnBreak;
      Store.autoAdvance(t.id);
      SyncManager.broadcastUpdate(t.id);
      playSound(wasBreak ? 'break_end' : 'level_up');
    }
  }
  lastAutoAdvanceLevel = t.currentLevel;
  lastAutoAdvanceBreak = t.isOnBreak;
}

// 渲染 =======
function renderScreen() {
  // 历史浏览 > URL 固定 > 活跃比赛；确保每个大屏只展示它自己的比赛
  const targetId = getScreenTargetId();
  const t = targetId ? Store.getTournament(targetId) : null;
  // 切换目标比赛时：收起上一场的冠军特效 / 颁奖台覆盖层，避免残留遮挡
  if (t && t.id !== screenTournamentId) {
    hideChampionCelebration();
    hideAwardPodium();
    lastChampionTournament = t;
  }
  if (!t) {
    document.getElementById('screenEmpty').classList.remove('hidden');
    document.getElementById('screenBody').classList.add('hidden');
    hideStatusOverlay();
    // 无活跃比赛时展示历史赛事总览（按日期分组，可展开/收起）
    renderHistoryOverview();
    return;
  }
  screenTournamentId = t.id;

  document.getElementById('screenEmpty').classList.add('hidden');
  document.getElementById('screenBody').classList.remove('hidden');

  // 浏览历史比赛时显示"返回赛事总览"按钮；URL 固定模式（?id=xxx）不显示
  const backBtn = document.getElementById('backOverviewBtn');
  if (backBtn) backBtn.classList.toggle('hidden', !browsingHistoryId || !!urlPinnedId);

  document.getElementById('screenTournamentName').textContent = t.name;
  // 俱乐部名称以服务器 config / 本地 settings 为准，避免旧比赛对象缓存旧名称
  document.getElementById('screenClubName').textContent = Store.getSettings().clubName || t.clubName || '智竞俱乐部';

  // 赛事类型 eyebrow
  const eyebrowEl = document.getElementById('screenEyebrow');
  if (eyebrowEl) {
    eyebrowEl.textContent = TOURNAMENT_TYPE_LABELS[t.type] || '日赛';
    eyebrowEl.classList.toggle('entertainment', !!(t.type && t.type.startsWith('entertainment')));
  }

  // 规则摘要（人数上限/报名截止/迟到注册/Rebuy）
  const rulesEl = document.getElementById('screenRules');
  if (rulesEl) {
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
    rulesEl.textContent = bits.length ? '📋 ' + bits.join(' ｜ ') : '';
  }

  renderScreenData();
}

function renderScreenData() {
  // 始终按大屏当前目标比赛渲染，不受管理端切换活跃比赛影响
  const targetId = getScreenTargetId();
  const t = targetId ? Store.getTournament(targetId) : null;
  if (!t || t.id !== screenTournamentId) {
    renderScreen();
    return;
  }

  const stats = Store.getTournamentStats(t.id);
  const blinds = Store.getCurrentBlinds(t.id);
  const remaining = Store.getRemainingTime(t.id);
  const isBreak = t.isOnBreak;
  const isFinished = t.status === 'finished';

  // 基准时长（休息用休息时长，正常级别用当前级别动态时长）
  const baseDuration = isBreak ? (t.breakDuration || 600) : Store.getLevelDuration(t, t.currentLevel || 0);

  // 状态覆盖层（暂停 / 结束 / 待开始） =====
  updateStatusOverlay(t, stats, remaining);

  // 冠军庆祝（结束瞬间触发一次，非历史浏览时全屏展示） =====
  if (isFinished && !browsingHistoryId) {
    if (championCelebratedId !== t.id) {
      championCelebratedId = t.id;
      showChampionCelebration(t, getChampion(t));
    }
  } else {
    hideChampionCelebration();
    // 切走/浏览历史时收起颁奖台（同一场已结束的比赛则保持常驻）
    hideAwardPodium();
  }

  // 盲注信息 =====
  const levelLabelEl = document.getElementById('levelLabel');
  if (levelLabelEl) {
    levelLabelEl.textContent = isFinished ? '比赛已结束' : isBreak ? '休息中' : '当前盲注';
  }
  document.getElementById('levelNumber').textContent =
    isFinished ? 'THE END'
    : isBreak ? 'BREAK'
    : (t.type && t.type.startsWith('entertainment'))
      // 娱乐赛级别统一显示为序号（不显示玩法主题名如"蘑菇1"）
      ? String(blinds.levelIndex + 1)
      : (blinds.current.name || ('Level ' + (blinds.levelIndex + 1))).replace('Level ', '');

  // 休息期间 currentLevel 已推进到下一级，blinds.current 即「休息后开始的级别」，与选手端 blindStructure[currentLevel] 一致；不再多跳一级
  const displayLevel = blinds.current;
  document.getElementById('blindSB').textContent = displayLevel.sb.toLocaleString();
  document.getElementById('blindBB').textContent = displayLevel.bb.toLocaleString();
  document.getElementById('blindAnte').textContent = (displayLevel.ante || 0).toLocaleString();

  // 下一级别
  const nextEl = document.getElementById('nextBlinds');
  if (isBreak) {
    nextEl.textContent = blinds.next
      ? `下一级别 → ${blinds.next.sb.toLocaleString()} / ${blinds.next.bb.toLocaleString()}`
      : '最终级别';
  } else if (blinds.next) {
    nextEl.textContent = `${blinds.next.sb.toLocaleString()} / ${blinds.next.bb.toLocaleString()}`;
  } else {
    nextEl.textContent = '最终级别';
  }

  // 倒计时 =====
  const timerEl = document.getElementById('timerDisplay');
  const barEl = document.getElementById('timerBar');
  const timerLabelEl = document.querySelector('.timer-label');

  // 先清除所有状态类
  timerEl.classList.remove('warning', 'urgent', 'urgent-final');
  barEl.classList.remove('warning', 'urgent', 'urgent-final');

  if (t.status === 'running') {
    timerLabelEl.textContent = isBreak ? '休息倒计时' : '下一级别倒计时';
    timerEl.textContent = formatTime(remaining);
    const progress = Math.max(0, Math.min(100, (remaining / baseDuration) * 100));
    barEl.style.width = progress + '%';

    if (remaining <= 5 && remaining >= 0) {
      timerEl.classList.add('urgent-final');
      barEl.classList.add('urgent-final');
      if (remaining !== lastDingSecond) {
        playSound((Store.getSettings() || {}).soundType || 'ding');
        lastDingSecond = remaining;
      }
    } else if (remaining <= 60) {
      timerEl.classList.add('urgent');
      barEl.classList.add('urgent');
      lastDingSecond = -1;
    } else if (remaining <= 300) {
      timerEl.classList.add('warning');
      barEl.classList.add('warning');
      lastDingSecond = -1;
    } else {
      lastDingSecond = -1;
    }
  } else if (t.status === 'paused') {
    timerLabelEl.textContent = '已暂停';
    timerEl.textContent = formatTime(remaining);
    timerEl.classList.add('warning');
    lastDingSecond = -1;
    const progress = Math.max(0, Math.min(100, (remaining / baseDuration) * 100));
    barEl.style.width = progress + '%';
  } else if (t.status === 'pending') {
    if (t.startTime && !isNaN(new Date(t.startTime).getTime())) {
      const st = new Date(t.startTime).getTime();
      const diffSec = Math.round((st - Date.now()) / 1000);
      if (diffSec > 0) {
        timerLabelEl.textContent = '距开赛';
        timerEl.textContent = formatTime(diffSec);
      } else {
        timerLabelEl.textContent = '开赛时间';
        timerEl.textContent = new Date(t.startTime).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
      }
    } else {
      timerLabelEl.textContent = '等待开赛';
      timerEl.textContent = '--:--';
    }
    barEl.style.width = '100%';
  } else if (isFinished) {
    timerLabelEl.textContent = '比赛结束';
    timerEl.textContent = '00:00';
    barEl.style.width = '0%';
  }

  // 统计信息 =====
  document.getElementById('statTotalPlayers').textContent = stats.totalPlayers;
  document.getElementById('statRemaining').textContent = stats.remainingPlayers;
  document.getElementById('statEliminated').textContent = stats.eliminatedPlayers;
  document.getElementById('statAvgStack').textContent = stats.avgStack.toLocaleString();
  document.getElementById('statRebuys').textContent = stats.totalRebuys;
  document.getElementById('statAddons').textContent = stats.totalAddons;
  const statTablesEl = document.getElementById('statTables');
  if (statTablesEl) statTablesEl.textContent = stats.tableCount;

  // 剩 1 人自动完赛倒计时横幅 =====
  const autoBanner = document.getElementById('autoFinishBanner');
  if (autoBanner) {
    const afAt = (t.status === 'running' && t.autoFinishAt) ? Number(t.autoFinishAt) : 0;
    if (afAt > Date.now()) {
      const sec = Math.max(1, Math.ceil((afAt - Date.now()) / 1000));
      autoBanner.classList.remove('hidden');
      autoBanner.textContent = `\uD83C\uDFC6 仅剩 1 名选手 · ${sec} 秒后自动结束比赛`;
    } else {
      autoBanner.classList.add('hidden');
    }
  }

  // Rebuy 阶段指示 =====
  const rebuyBadge = document.getElementById('rebuyBadge');
  if (rebuyBadge) {
    rebuyBadge.classList.toggle('hidden', !stats.inRebuyPeriod);
  }

  // 选手排名（数据变化时才重建） =====
  const rankingSignature = getRankingSignature(t);
  if (rankingSignature !== lastRankingSignature) {
    lastRankingSignature = rankingSignature;
    renderRankings(t);
  }

  // 奖励圈 =====
  // 签名含 kills：赏金猎人击杀/撤销后，进圈名单与击杀角标也需实时刷新（否则要手动刷新页面）
  const rewardSignature = (t.payoutPlaces || 0) + ':' + JSON.stringify(t.payoutTickets || []) + ':' + JSON.stringify(t.payoutMonthlyTickets || []) + ':' + JSON.stringify(t.payoutPoints || []) + ':' + JSON.stringify(t.customRewards || []) + ':' + stats.totalPlayers + ':kills:' + JSON.stringify((t.kills || []).map(k => k.id + ':' + k.killerId + ':' + k.victimId));
  if (rewardSignature !== lastPayoutSignature) {
    lastPayoutSignature = rewardSignature;
    renderRewardInfo(t, stats);
    renderItmList(t, stats);
  }

  // 底部信息 =====
  document.getElementById('footerBuyIn').textContent = `${Math.max(1, t.entryTickets || 1)} 张`;
  document.getElementById('footerBlindStructure').textContent = t.blindStructureName || '自定义';
  const statusMap = { pending: '待开始', running: '进行中', paused: '已暂停', finished: '已结束' };
  const footerStatusEl = document.getElementById('footerStatus');
  footerStatusEl.textContent = statusMap[t.status] || t.status;
  footerStatusEl.className = 'fs-value status-' + t.status;
  // 进圈口径以「后台设置的奖励圈名次 payoutPlaces」为唯一基准（门票/月票/积分/自定义奖励均按此发放），
  // 不使用奖金百分比口径的 stats.inMoney，避免两者口径不一致导致大屏数字与后台配置不符。
  const itmCount = (t.payoutPlaces || 0);
  document.getElementById('footerITM').textContent = itmCount + '名';
  document.getElementById('footerDuration').textContent = formatDuration(stats.duration);

  // 内容变化后重新计算手机端缩放
  fitScreenScale();
  fitHeroStage(); // 盲注主舞台自适应：大额盲注/长文本自动降号，不溢出面板
}

// 奖励圈渲染 =======
// 无奖金池：进圈选手按新建赛事设置的奖励圈获得奖励门票（payoutTickets）与积分（payoutPoints）
function renderRewardInfo(t, stats) {
  const el = document.getElementById('rewardInfo');
  if (!el) return;
  const places = t.payoutPlaces || 0;
  const tickets = t.payoutTickets || [];
  const monthly = t.payoutMonthlyTickets || [];
  const points = t.payoutPoints || [];
  const custom = Array.isArray(t.customRewards) ? t.customRewards : [];
  // 是否有任何奖励（固定奖励名册 或 任意自定义奖励项含正值）
  const hasFixed = places > 0;
  const hasCustom = custom.some(c => (c.values || []).some(v => Number(v) > 0));
  // 是否自动奖励（进圈名次/每名奖励任一为动态，或赏金猎人快捷动态）——无人报名时奖励圈尚未生成
  const autoReward = !!t.placesAuto || !!t.rewardAuto || (t.type === 'entertainment_bounty' && !!t.dynamicRewards);
  if (!hasFixed && !hasCustom) {
    if (autoReward) {
      el.innerHTML = `<div class="empty-state" style="padding:16px;"><div class="title">⚡ 随报名自动生成奖励圈</div><div style="font-size:12px;opacity:.8;margin-top:4px;">报名开始后按人数自动生成进圈名次与奖励</div></div>`;
      return;
    }
    el.innerHTML = `<div class="empty-state" style="padding:16px;"><div class="title">未设置奖励圈</div></div>`;
    return;
  }
  let html = `<div class="reward-count">${hasFixed ? `前 ${places} 名进入奖励圈 · 共 ${stats.totalPlayers} 人参赛` : '自定义奖励'}`;
  // 自动奖励徽标：未达触发条件（按所选依据）且开了门票池 → 现阶段为固定奖励，达标才触发动态池
  if (autoReward) {
    const minP = (t.rewardMinPlayers !== undefined && t.rewardMinPlayers !== null && t.rewardMinPlayers !== '')
      ? Math.max(1, parseInt(t.rewardMinPlayers, 10) || 20) : 20;
    const isTickets = t.rewardMinBasis === 'tickets';
    const _eT = Math.max(1, parseInt(t.entryTickets, 10) || 1);
    const _rT = Math.max(1, parseInt(t.rebuyTickets, 10) || 1);
    const _aT = Math.max(1, parseInt(t.addonTickets, 10) || 1);
    const _rN = (t.players || []).reduce((s, p) => s + (p.rebuyCount || 0), 0);
    const _aN = (t.players || []).reduce((s, p) => s + (p.addonCount || 0), 0);
    const trigVal = isTickets ? (stats.totalPlayers * _eT + _rN * _rT + _aN * _aT) : stats.totalPlayers;
    const basisName = isTickets ? '总票数' : '人';
    // 与 store/server 计算同一口径：门票池动态与赏金快捷动态均受门槛约束（纯名次动态不受影响）
    const bountyQuick = t.type === 'entertainment_bounty' && !!t.dynamicRewards && !t.placesAuto && !t.rewardAuto;
    if ((t.rewardAuto || bountyQuick) && trigVal < minP) {
      html += `<span class="reward-dynamic-badge" title="按${isTickets ? '总票数（报名+Rebuy+Addon）' : '报名人数'}统计，当前 ${trigVal} / ${minP}，未达标暂按固定奖励发放；达标后自动切换为动态分配">⚡ ${basisName}≥${minP} 触发动态</span>`;
    } else {
      html += `<span class="reward-dynamic-badge" title="奖励圈名次与奖励随报名人数自动更新">⚡ 随报名自动更新</span>`;
    }
  }
  html += `</div>`;
  html += `<div class="reward-table">`;
  // 行数上界 = max(payoutPlaces, 自定义奖励最大名次)（与后台/选手端一致）；自定义奖励与奖励圈解耦，服务器照此发放
  const rowCount = Math.max(places, maxCustomRewardIndex(custom));
  for (let i = 0; i < rowCount; i++) {
    const tk = tickets[i] || 0;
    const mt = monthly[i] || 0;
    const pt = points[i] || 0;
    const customHtml = custom.map(c => {
      const v = Number((c.values || [])[i] || 0);
      return v > 0 ? `<span class="rr-custom">${escapeHtml(c.name || '自定义')} ${v}</span>` : '';
    }).join('');
    html += `
      <div class="reward-row pos-${i + 1}">
        <div class="rr-pos">第 ${i + 1} 名</div>
        <div class="rr-reward">${tk > 0 ? `<span class="rr-ticket">🎫 ${tk} 张奖励门票</span>` : ''}${mt > 0 ? `<span class="rr-monthly">🗓 ${mt} 张月票</span>` : ''}${pt > 0 ? `<span class="rr-point">⭐ ${pt} 奖励积分</span>` : ''}${customHtml}</div>
      </div>`;
  }
  html += `</div>`;
  el.innerHTML = html;
}

// 自定义奖励中"含正值的最大名次"（1-based，无正值返回 0）
// 三端（admin / player / screen）共用同一算法，奖励表行数上界一律取 max(payoutPlaces, 本函数值)
function maxCustomRewardIndex(custom) {
  let maxIdx = 0;
  (custom || []).forEach(c => {
    (c.values || []).forEach((v, idx) => { if (Number(v) > 0 && idx + 1 > maxIdx) maxIdx = idx + 1; });
  });
  return maxIdx;
}

// 当前进圈选手（按当前排名取前 N 名）
function renderItmList(t, stats) {
  const el = document.getElementById('itmList');
  if (!el) return;
  const places = t.payoutPlaces || 0;
  const tickets = t.payoutTickets || [];
  const monthly = t.payoutMonthlyTickets || [];
  const points = t.payoutPoints || [];
  const custom = Array.isArray(t.customRewards) ? t.customRewards : [];
  // 名单上界与奖励表一致：max(payoutPlaces, 自定义奖励最大名次)，
  // 保证「配了自定义奖励但在奖励圈之外的名次」也出现在名单里（服务器确实会给这些名次发奖）。
  const rewardRows = Math.max(places, maxCustomRewardIndex(custom));
  if (!rewardRows) {
    const autoReward = !!t.placesAuto || !!t.rewardAuto || (t.type === 'entertainment_bounty' && !!t.dynamicRewards);
    el.innerHTML = autoReward
      ? `<div class="empty-state" style="padding:16px;"><div class="title">⚡ 随报名自动生成进圈名单</div></div>`
      : `<div class="empty-state" style="padding:16px;"><div class="title">暂无进圈名单</div></div>`;
    return;
  }
  const rankings = t.status === 'finished' ? getAllStandings(t) : Store.getPlayerRankings(t.id);
  const itmCount = Math.min(rewardRows, rankings.length);
  if (!itmCount) {
    el.innerHTML = `<div class="empty-state" style="padding:16px;"><div class="title">暂无选手数据</div></div>`;
    return;
  }
  let html = '';
  for (let i = 0; i < itmCount; i++) {
    const p = rankings[i];
    const tk = tickets[i] || 0;
    const mt = monthly[i] || 0;
    const pt = points[i] || 0;
    const customHtml = custom.map(c => {
      const v = Number((c.values || [])[i] || 0);
      return v > 0 ? `<span class="rr-custom">${escapeHtml(c.name || '自定义')} ${v}</span>` : '';
    }).join('');
    html += `
      <div class="itm-row">
        <div class="itm-rank">${i + 1}</div>
        <div class="player-avatar">${screenAvatarHtml(p)}</div>
        <div class="itm-name">${escapeHtml(p.name)}${t.type === 'entertainment_bounty' ? killBadgeHtml(t, p.id) : ''}</div>
        <div class="itm-reward">${tk > 0 ? `<span class="rr-ticket">🎫 ${tk} 张奖励门票</span>` : ''}${mt > 0 ? `<span class="rr-monthly">🗓 ${mt} 张月票</span>` : ''}${pt > 0 ? `<span class="rr-point">⭐ ${pt} 奖励积分</span>` : ''}${customHtml}</div>
      </div>`;
  }
  el.innerHTML = html;
}

// 状态覆盖层 =======
function updateStatusOverlay(t, stats, remaining) {
  const overlay = document.getElementById('statusOverlay');
  const pendingBanner = document.getElementById('pendingBanner');
  if (!overlay) return;

  // 浏览历史比赛时：不显示全屏遮罩，直接展示最终排名/奖池等结果数据
  if (browsingHistoryId) {
    hideStatusOverlay();
    if (pendingBanner) pendingBanner.classList.add('hidden');
    return;
  }

  if (t.status === 'paused') {
    overlay.classList.remove('hidden');
    overlay.className = 'screen-status-overlay paused';
    document.getElementById('statusIcon').textContent = '\u23F8'; // ⏸
    document.getElementById('statusTitle').textContent = '比赛已暂停';
    document.getElementById('statusSub').textContent =
      `本级别剩余 ${formatTime(remaining)} · 恢复后自动继续`;
    if (pendingBanner) pendingBanner.classList.add('hidden');
  } else if (t.status === 'finished') {
    // 冠军庆祝层已全屏展示，这里不重复盖一层（无冠军数据时才回退到简洁遮罩）
    if (!getChampion(t)) {
      overlay.classList.remove('hidden');
      overlay.className = 'screen-status-overlay finished';
      document.getElementById('statusIcon').textContent = '\uD83C\uDFC6'; // 🏆
      document.getElementById('statusTitle').textContent = '比赛已结束';
      document.getElementById('statusSub').textContent = '恭喜所有获奖选手';
    } else {
      hideStatusOverlay();
    }
    if (pendingBanner) pendingBanner.classList.add('hidden');
  } else if (t.status === 'pending') {
    // 待开始时显示轻量横幅，不遮挡内容
    hideStatusOverlay();
    if (pendingBanner) {
      pendingBanner.classList.remove('hidden');
      pendingBanner.textContent = `\u23F3 比赛待开始 · 当前 ${stats.totalPlayers} 名选手已登记`;
    }
  } else {
    hideStatusOverlay();
    if (pendingBanner) pendingBanner.classList.add('hidden');
  }
}

function hideStatusOverlay() {
  const overlay = document.getElementById('statusOverlay');
  if (overlay) overlay.classList.add('hidden');
}

// 冠军庆祝层（比赛结束瞬间，动态特效） =======
let championCelebratedId = null;
// 庆祝层自动收起定时器（展示 30s 后自动进入颁奖台，不永久遮挡大屏）
let champAutoHideTimer = null;
// 庆祝层展示时长（毫秒）
const CHAMP_CELEBRATE_DURATION = 30000;
// 记录触发庆祝的比赛对象，供 30s 后进入颁奖台
let lastChampionTournament = null;

// 生成金色粒子（一次性，挂载到庆祝层）
function spawnChampConfetti(count) {
  const layer = document.getElementById('champConfetti');
  if (!layer) return;
  layer.innerHTML = '';
  const colors = ['#f5d78e', '#e8c066', '#d9a84e', '#fff3d6', '#c9a24b', '#f0e2bd'];
  const frag = document.createDocumentFragment();
  for (let i = 0; i < (count || 80); i++) {
    const s = document.createElement('span');
    const size = 5 + Math.random() * 9;
    s.style.cssText = [
      'left:' + (Math.random() * 100).toFixed(2) + '%',
      'width:' + size.toFixed(1) + 'px',
      'height:' + (size * (0.6 + Math.random() * 0.8)).toFixed(1) + 'px',
      'background:' + colors[Math.floor(Math.random() * colors.length)],
      'animation-delay:' + (Math.random() * 4).toFixed(2) + 's',
      'animation-duration:' + (3.2 + Math.random() * 3.5).toFixed(2) + 's',
      'opacity:' + (0.55 + Math.random() * 0.45).toFixed(2),
      'border-radius:' + (Math.random() > 0.5 ? '50%' : '1px'),
    ].join(';');
    frag.appendChild(s);
  }
  layer.appendChild(frag);
}

function showChampionCelebration(t, champ) {
  const layer = document.getElementById('championCelebration');
  if (!layer) return;
  lastChampionTournament = t || null;
  const avatarEl = document.getElementById('champAvatar');
  if (champ) {
    const img = champ.avatar && isSafeAvatarImg(champ.avatar);
    avatarEl.innerHTML = img
      ? `<img src="${champ.avatar}" alt="${escapeHtml(champ.name)}">`
      : `<span class="champ-avatar-emoji">${champ.avatar ? escapeHtml(champ.avatar) : escapeHtml((champ.name || '?').charAt(0).toUpperCase())}</span>`;
    document.getElementById('champName').textContent = champ.name || '--';
    document.getElementById('champEvent').textContent = t.name || '';
  } else {
    avatarEl.innerHTML = `<span class="champ-avatar-emoji">&#127942;</span>`;
    document.getElementById('champName').textContent = '恭喜完赛';
    document.getElementById('champEvent').textContent = t.name || '';
  }
  layer.classList.remove('hidden');
  // 30s 特效期内分三次撒金色粒子，营造持续庆典
  spawnChampConfetti(120);
  const sprinkle = [1.2, 2.6, 4.2, 6.5].map((s, i) => setTimeout(() => spawnChampConfetti(60 + i * 20), s * 1000));
  layer._sprinkleTimers = sprinkle;
  // 点击庆祝层任意位置可跳过特效直接进入颁奖台
  layer.onclick = () => {
    if (layer._sprinkleTimers) layer._sprinkleTimers.forEach(clearTimeout);
    hideChampionCelebration();
    if (lastChampionTournament) showAwardPodium(lastChampionTournament);
  };
  // 自动收起：30s 后进入「恭喜进圈 / 颁奖」领奖台页
  if (champAutoHideTimer) clearTimeout(champAutoHideTimer);
  champAutoHideTimer = setTimeout(() => {
    if (layer._sprinkleTimers) layer._sprinkleTimers.forEach(clearTimeout);
    hideChampionCelebration();
    if (lastChampionTournament) showAwardPodium(lastChampionTournament);
  }, CHAMP_CELEBRATE_DURATION);
}

function hideChampionCelebration() {
  const layer = document.getElementById('championCelebration');
  if (layer) layer.classList.add('hidden');
  if (champAutoHideTimer) {
    clearTimeout(champAutoHideTimer);
    champAutoHideTimer = null;
  }
}

// 颁奖台（冠军特效后展示：冠/亚/季军领奖台 + 其余获奖名次，特效常驻循环） =======
const awardSparkleEmojis = ['✨', '🎉', '🎊', '⭐', '🥂', '🏅', '🎇', '🌟'];
let awardSparkleTimer = null;

// 领奖台卡片（rankName: 冠军/亚军/季军；纯展示名字/头像/名次，不显示筹码）
function podiumCardHtml(p, cls, medal, rankName) {
  const color = cls === 'first' ? '#f5d78e' : cls === 'second' ? '#c6cbd9' : '#e6b48c';
  return `
    <div class="award-card ${cls}">
      <div class="award-medal">${medal}</div>
      <div class="award-avatar" style="color:${color};">${screenAvatarHtml(p)}</div>
      <div class="award-name" style="color:${color};">${escapeHtml(p.name || '--')}</div>
      <div class="award-place">${rankName}</div>
    </div>`;
}

// 颁奖台星光特效：持续循环飘出星光/彩带 emoji，直到颁奖页被关闭
function startAwardSparkles(el) {
  stopAwardSparkles();
  const emojis = () => awardSparkleEmojis[Math.floor(Math.random() * awardSparkleEmojis.length)];
  const make = (burst) => {
    const n = burst ? 14 : 1;
    for (let i = 0; i < n; i++) {
      const s = document.createElement('span');
      s.className = 'award-sparkle';
      s.textContent = emojis();
      s.style.left = (4 + Math.random() * 92).toFixed(1) + '%';
      s.style.fontSize = (12 + Math.random() * 22).toFixed(1) + 'px';
      s.style.animationDelay = (Math.random() * 0.8).toFixed(2) + 's';
      if (burst) s.style.animationDuration = (3.2 + Math.random() * 2.6).toFixed(2) + 's';
      el.appendChild(s);
      setTimeout(() => s.remove(), 5600);
    }
  };
  // 开场大爆发 + 之后持续细流 + 周期性小爆发
  make(true);
  awardSparkleTimer = setInterval(() => {
    make(Math.random() < 0.16);
  }, 520);
}
function stopAwardSparkles() {
  if (awardSparkleTimer) { clearInterval(awardSparkleTimer); awardSparkleTimer = null; }
}

function showAwardPodium(t) {
  const el = document.getElementById('awardPodium');
  if (!el || !t) return;
  const champ = getChampion(t);
  const players = (t.players || []).slice();
  // 冠军 = 存活最后一名（或 finishPosition=1），其余按淘汰名次/筹码排
  const ranked = [];
  const champId = champ ? champ.id : null;
  if (champ) ranked.push(champ);
  players
    .filter(p => p.id !== champId)
    .sort((a, b) => {
      const fa = a.finishPosition || 999;
      const fb = b.finishPosition || 999;
      if (fa !== fb) return fa - fb;
      return (b.stack || 0) - (a.stack || 0);
    })
    .forEach(p => ranked.push(p));
  if (ranked.length === 0) return;

  // 领奖台视觉顺序：左=亚军，中=冠军（最高），右=季军
  const top = [ranked[1], ranked[0], ranked[2]];
  const meta = [
    { cls: 'second', medal: '&#129352;', label: '亚军' },
    { cls: 'first', medal: '&#129351;', label: '冠军' },
    { cls: 'third', medal: '&#129353;', label: '季军' },
  ];
  const stage = top.map((p, i) => (p ? podiumCardHtml(p, meta[i].cls, meta[i].medal, meta[i].label) : '')).join('');

  // 其余获奖名次：仅展示名次 + 头像 + 名字（颁奖页不显示筹码，也不列奖励明细）
  const customArr = Array.isArray(t.customRewards) ? t.customRewards : [];
  const rewardRows = Math.max(t.payoutPlaces || 0, maxCustomRewardIndex(customArr));
  const others = ranked.slice(3, Math.max(3, Math.min(rewardRows, 30)));
  const othersHtml = others.length
    ? `<div class="award-others"><table><thead><tr><th>名次</th><th>选手</th></tr></thead><tbody>` +
      others.map((p, idx) => {
        const rank = idx + 4;
        const rowCls = rank <= 3 ? `award-row-${rank}` : '';
        return `<tr><td class="${rowCls}">第 ${rank} 名</td><td class="${rowCls}"><span class="award-row-avatar">${screenAvatarHtml(p)}</span><span class="award-row-name">${escapeHtml(p.name || '--')}</span></td></tr>`;
      }).join('') + `</tbody></table></div>`
    : '';

  el.innerHTML = `
    <div class="award-rays"></div>
    <div class="award-head">
      <div class="award-head-title">🏆 恭喜进圈 · 颁奖典礼</div>
      <div class="award-head-sub">${escapeHtml(t.name || '')}</div>
    </div>
    <div class="award-stage">${stage}</div>
    ${othersHtml}
    <div class="award-tip">&#127942; 恭喜以上获奖选手</div>`;
  el.classList.remove('hidden');
  el.onclick = () => hideAwardPodium();
  startAwardSparkles(el);
}

function hideAwardPodium() {
  const el = document.getElementById('awardPodium');
  if (el) el.classList.add('hidden');
  stopAwardSparkles();
}

// 获取冠军（名次为1 或 场上最后一名选手）
function getChampion(t) {
  const players = t.players || [];
  const byPosition = players.find(p => p.finishPosition === 1);
  if (byPosition) return byPosition;
  const remaining = players.filter(p => p.status !== 'eliminated');
  if (remaining.length === 1) return remaining[0];
  return [...players].sort((a, b) => b.stack - a.stack)[0] || null;
}

// 排名签名（判断是否需要重建 DOM） =======
function getRankingSignature(t) {
  // 大屏排名始终显示所有参赛选手（含淘汰），按存活/筹码/完赛名次排序
  const players = getAllStandings(t);
  return players.slice(0, 20).map(p =>
    `${p.id}:${p.stack}:${p.status}:${p.rebuyCount || 0}:${p.addonCount || 0}:${p.finishPosition || ''}:${p.tableNo || 1}:${p.seatNo || 1}:${killCountOf(t, p.id)}`
  ).join('|') + `:kills:${JSON.stringify((t.kills || []).map(k => k.id + ':' + k.killerId + ':' + k.victimId))}`;
}

// 赏金猎人：某选手当前击杀数（t.kills 中 killerId 匹配数）
function killCountOf(t, playerId) {
  if (!t || !Array.isArray(t.kills) || !playerId) return 0;
  let n = 0;
  for (const k of t.kills) if (k && k.killerId === playerId) n++;
  return n;
}
// 名字后击杀角标 HTML（击杀数 >0 才显示，未读消息样式）
function killBadgeHtml(t, playerId) {
  const n = killCountOf(t, playerId);
  return n > 0 ? `<span class="player-kill-badge" title="已击杀 ${n} 名选手">${n > 99 ? '99+' : n}</span>` : '';
}

// 获取最终排名（比赛结束后显示完整名次）
function getAllStandings(t) {
  const players = (t.players || []).slice();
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
  return players;
}

// 渲染选手头像：优先图片 dataURL，其次 emoji/文本，最后昵称首字母
function isSafeAvatarImg(avatar) {
  return !!(avatar && /^data:image\/(png|jpe?g|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(avatar));
}
function screenAvatarHtml(p) {
  const name = p.name || '?';
  if (p.avatar && isSafeAvatarImg(p.avatar)) {
    return `<img src="${p.avatar}" alt="${escapeHtml(name)}">`;
  }
  const text = p.avatar ? escapeHtml(p.avatar) : escapeHtml(name.charAt(0).toUpperCase());
  return text;
}

function renderRankings(t) {
  // 大屏左侧排名始终显示所有参赛选手：存活者按筹码倒序在前，淘汰者按完赛名次在后
  const rankings = getAllStandings(t);
  const listEl = document.getElementById('rankingList');

  if (rankings.length === 0) {
    listEl.innerHTML = '<div class="empty-state" style="padding: 40px;"><div class="title">暂无选手数据</div></div>';
    return;
  }

  let html = '';
  // 左侧排名显示所有参赛选手（淘汰者在下方），列表区域可滚动
  const displayCount = rankings.length;

  for (let i = 0; i < displayCount; i++) {
    const p = rankings[i];
    const isEliminated = p.status === 'eliminated';
    const rankClass = (i < 3 ? `rank-${i + 1}` : '') + (isEliminated ? ' eliminated' : '');

    let metaText = `第${p.tableNo || 1}桌 · ${p.seatNo || 1}号`;
    if (p.rebuyCount > 0) metaText += ` | Rebuy ${p.rebuyCount}`;
    if (p.addonCount > 0) metaText += ` | Addon ${p.addonCount}`;
    if (isEliminated) {
      metaText = `第 ${p.finishPosition || (i + 1)} 名 · 已淘汰`;
    }

    const displayStack = isEliminated ? 0 : (p.stack || 0);

    html += `
      <div class="ranking-item ${rankClass}">
        <div class="rank-num">${i + 1}</div>
        <div class="player-avatar">${screenAvatarHtml(p)}</div>
        <div class="player-info">
          <div class="player-name">${escapeHtml(p.name)}${t.type === 'entertainment_bounty' ? killBadgeHtml(t, p.id) : ''}</div>
          <div class="player-meta">${metaText}</div>
        </div>
        <div class="player-stack">
          ${displayStack.toLocaleString()}
          <span class="stack-label">chips</span>
        </div>
      </div>`;
  }

  listEl.innerHTML = html;
}

// 时钟 =======
function updateClock() {
  const now = new Date();
  const hours = String(now.getHours()).padStart(2, '0');
  const minutes = String(now.getMinutes()).padStart(2, '0');
  const seconds = String(now.getSeconds()).padStart(2, '0');
  document.getElementById('screenClock').textContent = `${hours}:${minutes}:${seconds}`;

  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  const weekDays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  document.getElementById('screenDate').textContent = `${year}-${month}-${day} ${weekDays[now.getDay()]}`;
}

// 声音提醒 =======
function playSound(type) {
  const settings = Store.getSettings();
  if (settings.soundEnabled === false) return;

  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    if (type === 'level_up') {
      // 升盲：双音提示
      playTone(ctx, 660, 0, 0.18, 0.15);
      playTone(ctx, 880, 0.2, 0.3, 0.15);
    } else if (type === 'break_end') {
      // 休息结束
      playTone(ctx, 440, 0, 0.2, 0.12);
      playTone(ctx, 660, 0.22, 0.2, 0.12);
      playTone(ctx, 880, 0.44, 0.35, 0.14);
    } else if (type === 'bell') { playBell(ctx); }
    else if (type === 'beep') { playBeep(ctx); }
    else if (type === 'chime') { playChime(ctx); }
    else if (type === 'dingdong') { playDingdong(ctx); }
    else if (type === 'alarm') { playAlarm(ctx); }
    else if (type === 'marimba') { playMarimba(ctx); }
    else if (type === 'coo') { playCoo(ctx); }
    else if (type === 'siren') { playSiren(ctx); }
    else { playDing(ctx); } // ding / reminder / 未知类型一律兜底为「叮叮叮」
  } catch(e) { /* 忽略音频错误 */ }
}

function playDing(ctx) {  // 叮叮叮：三声急促高频
  playTone(ctx, 988, 0, 0.12, 0.18);
  playTone(ctx, 988, 0.18, 0.12, 0.18);
  playTone(ctx, 988, 0.36, 0.14, 0.18);
}
function playBell(ctx) {  // 铃铛：三角波基频 + 泛音，清脆带余韵
  playTone(ctx, 1046, 0, 0.45, 0.20, 'triangle');
  playTone(ctx, 1568, 0.02, 0.50, 0.10, 'triangle');
  playTone(ctx, 2093, 0.04, 0.40, 0.05, 'triangle');
}
function playBeep(ctx) {  // 滴滴：两声短促方波
  playTone(ctx, 1760, 0, 0.08, 0.16, 'square');
  playTone(ctx, 1760, 0.16, 0.09, 0.16, 'square');
}
function playChime(ctx) { // 钟声：三音下行，悠扬
  playTone(ctx, 880, 0, 0.50, 0.18);
  playTone(ctx, 660, 0.16, 0.50, 0.16);
  playTone(ctx, 440, 0.32, 0.70, 0.14);
}
function playDingdong(ctx) { // 叮咚：门铃双音（低→高）
  playTone(ctx, 784, 0, 0.24, 0.18);
  playTone(ctx, 1046, 0.24, 0.36, 0.18);
}
function playAlarm(ctx) { // 警报：双音交替，紧迫
  playTone(ctx, 880, 0, 0.12, 0.18, 'square');
  playTone(ctx, 660, 0.14, 0.12, 0.18, 'square');
  playTone(ctx, 880, 0.28, 0.12, 0.18, 'square');
  playTone(ctx, 660, 0.42, 0.14, 0.18, 'square');
}
function playMarimba(ctx) { // 木琴：上行三音，明快
  playTone(ctx, 523, 0, 0.16, 0.16, 'triangle');
  playTone(ctx, 659, 0.14, 0.16, 0.16, 'triangle');
  playTone(ctx, 784, 0.28, 0.24, 0.16, 'triangle');
}
function playCoo(ctx) { // 布谷：两声哨音（高→低）
  playTone(ctx, 587, 0, 0.12, 0.16, 'sine');
  playTone(ctx, 440, 0.16, 0.20, 0.16, 'sine');
  playTone(ctx, 587, 0.42, 0.12, 0.16, 'sine');
  playTone(ctx, 440, 0.58, 0.20, 0.16, 'sine');
}
function playSiren(ctx) { // 警笛：锯齿波频率扫频起伏
  const o = ctx.createOscillator(), g = ctx.createGain();
  o.connect(g); g.connect(ctx.destination);
  o.type = 'sawtooth';
  const s = ctx.currentTime;
  o.frequency.setValueAtTime(520, s);
  o.frequency.linearRampToValueAtTime(1040, s + 0.3);
  o.frequency.linearRampToValueAtTime(520, s + 0.6);
  g.gain.setValueAtTime(0.001, s);
  g.gain.exponentialRampToValueAtTime(0.16, s + 0.05);
  g.gain.exponentialRampToValueAtTime(0.001, s + 0.6);
  o.start(s); o.stop(s + 0.62);
}

function playTone(ctx, freq, delay, duration, volume, wave) {
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.type = wave || 'sine';
  osc.frequency.value = freq;
  const start = ctx.currentTime + delay;
  gain.gain.setValueAtTime(volume, start);
  gain.gain.exponentialRampToValueAtTime(0.001, start + duration);
  osc.start(start);
  osc.stop(start + duration);
}

// 轻量提示（大屏页独立使用，不依赖后台页的 showToast）
function showToast(message, type = 'info', duration = 3000) {
  let el = document.getElementById('screenToast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'screenToast';
    el.style.cssText = 'position:fixed;left:50%;bottom:calc(24px + env(safe-area-inset-bottom,0px));transform:translateX(-50%);z-index:3000;max-width:86vw;padding:10px 16px;border-radius:10px;background:rgba(20,28,46,.96);color:#fff;font-size:14px;line-height:1.5;border:1px solid rgba(255,215,130,.35);box-shadow:0 10px 30px rgba(0,0,0,.45);opacity:0;transition:opacity .25s;pointer-events:none;text-align:center;';
    document.body.appendChild(el);
  }
  el.textContent = message;
  el.style.opacity = '1';
  clearTimeout(el._t);
  el._t = setTimeout(() => { el.style.opacity = '0'; }, duration);
}

// 检测当前浏览器是否支持网页全屏 API（iOS Safari 不支持任意元素全屏）
// 全屏 =======
// iOS Safari 等不支持网页全屏 API：点击后弹 toast 提示「添加到主屏幕获得全屏体验」，避免静默失败。
function toggleFullscreen() {
  const fsEl = document.querySelector('.screen-body') || document.documentElement;
  const reqFs = fsEl.requestFullscreen
    ? fsEl.requestFullscreen.bind(fsEl)
    : (fsEl.webkitRequestFullscreen ? fsEl.webkitRequestFullscreen.bind(fsEl) : null);
  const isFs = document.fullscreenElement || document.webkitFullscreenElement;
  if (isFs) {
    const exit = document.exitFullscreen || document.webkitExitFullscreen;
    if (exit) { try { exit.call(document); } catch (e) { /* ignore */ } }
    return;
  }
  if (!reqFs) {
    showToast('当前浏览器不支持网页全屏（iOS Safari），请用浏览器「添加到主屏幕」后全屏打开', 'info', 4200);
    return;
  }
  try {
    const p = reqFs();
    if (p && typeof p.catch === 'function') p.catch(e => {
      console.warn('全屏请求失败:', e);
      showToast('无法进入全屏，可改用浏览器「添加到主屏幕」获得全屏体验', 'info', 3600);
    });
  } catch (e) {
    console.warn('全屏请求失败:', e);
    showToast('无法进入全屏，可改用浏览器「添加到主屏幕」获得全屏体验', 'info', 3600);
  }
}

// 手机/小屏自动缩放：以 1280×720 设计稿整体等比 contain 缩放。
// 不能量 .screen-body 自然尺寸（min-height:100dvh 恒 ≥ 视口），须用固定基准。
const SCREEN_DESIGN_W = 1280;
const SCREEN_DESIGN_H = 720;

function resetScreenScale(body) {
  body.classList.remove('screen-scaled');
  body.style.width = '';
  body.style.height = '';
  body.style.minWidth = '';
  body.style.minHeight = '';
  body.style.maxWidth = '';
  body.style.maxHeight = '';
  body.style.position = '';
  body.style.left = '';
  body.style.top = '';
  body.style.transform = '';
  body.style.transformOrigin = '';
}

function fitScreenScale() {
  const body = document.querySelector('.screen-body');
  if (!body || body.classList.contains('hidden')) return;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  // 视口达到设计稿基准（桌面/笔记本/大屏）：原生布局，不缩放
  if (vw >= SCREEN_DESIGN_W && vh >= SCREEN_DESIGN_H) {
    resetScreenScale(body);
    return;
  }
  // contain 等比缩放：宽高比取较小者，保证完整显示、不裁切、不滚动
  const scale = Math.min(vw / SCREEN_DESIGN_W, vh / SCREEN_DESIGN_H);
  body.classList.add('screen-scaled');
  body.style.width = SCREEN_DESIGN_W + 'px';
  body.style.height = SCREEN_DESIGN_H + 'px';
  // 关键：清掉 CSS 的 min-height:100dvh / min-width，否则尺寸约束会覆盖上面的设定
  body.style.minWidth = '0';
  body.style.minHeight = '0';
  body.style.maxWidth = 'none';
  body.style.maxHeight = 'none';
  body.style.position = 'absolute';
  body.style.left = Math.round((vw - SCREEN_DESIGN_W * scale) / 2) + 'px';
  body.style.top = Math.round((vh - SCREEN_DESIGN_H * scale) / 2) + 'px';
  body.style.transformOrigin = 'top left';
  body.style.transform = 'scale(' + scale + ')';
}

let _screenScaleTimer = null;
function scheduleFitScreenScale() {
  if (_screenScaleTimer) cancelAnimationFrame(_screenScaleTimer);
  _screenScaleTimer = requestAnimationFrame(() => { _screenScaleTimer = null; fitScreenScale(); fitHeroStage(); });
}

// 盲注主舞台自适应：面板内内容（盲注数字 / 前注行 / 倒计时）超出可用宽高时整体等比缩小。
// 只缩不放（k ≤ 1）：常规数值仍按设计字号显示；超大额盲注（如 50,000 / 100,000）自动降号，
// 保证「计时板 + 大小盲注」始终完整落在面板内，不溢出界面。
// 说明：测量统一用布局像素（clientWidth / offsetWidth，不受外层整体缩放影响）。
function fitHeroStage() {
  const hero = document.getElementById('blindHero');
  const box = document.getElementById('heroFit');
  if (!hero || !box) return;
  box.style.transform = 'none'; // 先复位再测量，避免上一次缩放残留影响判断
  if (!hero.clientWidth || !hero.clientHeight) return;
  const cs = getComputedStyle(hero);
  const padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
  const padY = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
  const availW = hero.clientWidth - padX - 2;
  const availH = hero.clientHeight - padY - 2;
  // 关键：先让整块按「内容自然尺寸」（max-content）布局再量。
  // 若直接量子元素 offsetWidth，会被父容器宽度钳制（flex 子项宽度不超出容器），
  // 实际已经溢出的文本行会被量成「没超」，导致 k 恒为 1、缩放形同虚设。
  box.style.width = 'max-content';
  const natW = box.offsetWidth;
  const natH = box.offsetHeight;
  box.style.width = ''; // 还原 CSS 的 width:100%
  if (!natW || !natH || availW <= 0 || availH <= 0) return;
  const k = Math.min(1, availW / natW, availH / natH);
  if (k < 0.995) box.style.transform = 'scale(' + (Math.floor(k * 1000) / 1000) + ')';
}

function _syncFullscreenBtn() {
  const btn = document.getElementById('fullscreenBtn');
  if (!btn) return;
  const isFs = document.fullscreenElement || document.webkitFullscreenElement;
  btn.classList.toggle('hidden', !!isFs);
}
// 全屏切换后视口尺寸分多帧更新，需同步按钮显隐并多次兜底重算缩放
function _onFullscreenChange() {
  _syncFullscreenBtn();
  scheduleFitScreenScale();
  setTimeout(fitScreenScale, 120);
  setTimeout(fitScreenScale, 320);
}
document.addEventListener('fullscreenchange', _onFullscreenChange);
document.addEventListener('webkitfullscreenchange', _onFullscreenChange);

// 辅助 =======
function formatTime(seconds) {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function formatDuration(seconds) {
  if (!seconds || seconds <= 0) return '--:--';
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (h > 0) return `${h}小时${m}分`;
  return `${m}分钟`;
}

function escapeHtml(str) {
  if (!str) return '';
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

// 键盘快捷键
document.addEventListener('keydown', (e) => {
  if (e.key === 'f' || e.key === 'F') {
    toggleFullscreen();
    return;
  }
  // ESC：全屏时由浏览器负责退出全屏；未全屏时关闭颁奖台/冠军庆祝覆盖层
  if (e.key === 'Escape') {
    const award = document.getElementById('awardPodium');
    if (award && !award.classList.contains('hidden')) { hideAwardPodium(); return; }
    const champ = document.getElementById('championCelebration');
    if (champ && !champ.classList.contains('hidden')) hideChampionCelebration();
  }
});
