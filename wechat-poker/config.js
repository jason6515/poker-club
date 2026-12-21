/**
 * 服务器地址配置
 * ------------------------------------------------------------------
 * 小程序通过 HTTP / WebSocket 直连俱乐部服务端（桌面版主程序）。
 * 把 HOST 改成运行服务端那台电脑的「局域网 IP」，手机与电脑连同一 WiFi 即可访问。
 * 本机用微信开发者工具调试时也可填 127.0.0.1（需在开发者工具中勾选
 * 「详情 → 本地设置 → 不校验合法域名」）。
 */
// LAN IP 随 DHCP 可能变化：连不上服务器时用 ipconfig 查当前 IPv4 更新此处；公网部署填域名或公网 IP。
const HOST = '124.222.197.252';
const PORT = 9090;

// API Key：须与服务器端 config.json 的 apiKey（或环境变量 POKER_API_KEY）一致。
// 服务器未配置 key 时留空即可（开放模式）；公网部署务必填上，否则任何请求都会被拒绝(401)。
const API_KEY = '9fc9911534dbf1f6290143fe98d492027f442441b0889d7d';

// 备用地址：主 HOST 连不上时依次尝试（公网可填域名 + 本机回环等）。留空数组表示只用 HOST。
const FALLBACK_HOSTS = [];

module.exports = {
  host: HOST,
  port: PORT,
  apiKey: API_KEY,
  fallbackHosts: FALLBACK_HOSTS,
  baseUrl: 'http://' + HOST + ':' + PORT,
  wsUrl: 'ws://' + HOST + ':' + PORT,
  // 赛事类型中文标签（与三端保持一致）
  EVENT_TYPE_LABELS: {
    daily: '日赛',
    weekly: '周赛',
    monthly: '月赛',
    master: '🎖 大师赛',
    champion: '🏆 冠军赛',
    invitational: '📩 邀请赛',
    entertainment_mushroom: '娱乐赛 · 蘑菇游戏',
    entertainment_hotpot: '娱乐赛 · 火锅游戏',
    entertainment_highhand: '娱乐赛 · 高手牌池',
    entertainment_fishpool: '娱乐赛 · 鱼塘池',
    entertainment_squid: '娱乐赛 · 鱿鱼标记',
    entertainment_squidpool: '娱乐赛 · 鱿鱼池',
    entertainment_standup: '娱乐赛 · 起立游戏',
    entertainment_hell: '娱乐赛 · 地狱游戏',
    entertainment_rollercoaster: '娱乐赛 · 过山车',
    entertainment_firetruck: '娱乐赛 · 消防车',
    entertainment_72: '娱乐赛 · 7-2 游戏',
    entertainment_bombbonus: '娱乐赛 · 炸弹奖励',
    entertainment_bounty: '娱乐赛 · 赏金猎人',
    entertainment_bombpot: '娱乐赛 · 炸弹池',
    entertainment_ocean: '娱乐赛 · 海洋游戏',
    entertainment_bubble: '娱乐赛 · 泡泡局',
    entertainment_trafficlight: '娱乐赛 · 红绿灯',
    entertainment_monopoly: '娱乐赛 · 大富翁',
  },
};
