// 「我的」页面可折叠区块守卫（无需服务器）：
//   ① 网页选手端：邀请函与流水都必须可折叠（标题可点、箭头随状态变化、折叠状态本地持久化）
//   ② 微信小程序：同样可折叠（data 状态 + 方法 + bindtap + wx:if 包裹）
//   ③ 邀请函为空时说明常显（无可折叠内容时不出现空标题）
// 背景：邀请函一多，「我的」页会被撑得很长，因此与「我的流水」统一为可折叠区块。
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

let pass = 0, fail = 0;
function ok(cond, name) { if (cond) { pass++; console.log('  PASS  ' + name); } else { fail++; console.log('  FAIL  ' + name); } }
function must(src, re, name) { ok(re.test(src), name); }
function mustNot(src, re, name) { ok(!re.test(src), name); }

const player = read('js/player.js');
const mineJs = read('wechat-poker/pages/mine/mine.js');
const mineWxml = read('wechat-poker/pages/mine/mine.wxml');

console.log('\n== 网页选手端（player.js）==');
must(player, /function toggleMineSection\(storageKey, wrapId\)/, '折叠逻辑抽成共用函数（流水 / 邀请函同一实现）');
must(player, /toggleMyInvitations\(\)\s*\{\s*toggleMineSection\('poker_mine_inv_collapsed', 'mineInvWrap'\);/, '邀请函折叠走共用函数，状态键独立');
must(player, /toggleMyTransactions\(\)\s*\{\s*toggleMineSection\('poker_mine_tx_collapsed', 'mineTxWrap'\);/, '流水折叠同样走共用函数');
must(player, /id="mineInvWrap"/, '邀请函折叠容器 #mineInvWrap 就位');
must(player, /id="mineTxWrap"/, '流水折叠容器 #mineTxWrap 就位');
must(player, /onclick="PlayerApp\.toggleMyInvitations\(\)"/, '邀请函标题可点击折叠');
must(player, /poker_mine_inv_collapsed'\) !== '0'/, '邀请函默认折叠（与流水一致）');
must(player, /invCollapsed \? '▸ 展开' : '▾ 收起'/, '邀请函箭头随状态变化');
ok(/toggleMyTransactions,\s*\n\s*toggleMyInvitations,/.test(player), '两个折叠函数都已导出到 PlayerApp（内联 onclick 可调用）');
// 空列表时说明常显：不能把「暂无邀请函」也塞进折叠容器里（否则只剩一个空标题）
must(player, /if \(!invHasItems\) \{[\s\S]{0,240}?暂无邀请函/, '邀请函为空时说明常显（不随折叠隐藏）');
mustNot(player, /localStorage\.getItem\('poker_mine_inv_collapsed'\)\s*===/, '不用 === 判断（默认值必须是折叠）');

console.log('\n== 微信小程序（mine）==');
must(mineJs, /invCollapsed: true/, 'data 含 invCollapsed（默认折叠）');
must(mineJs, /toggleInv\(\)\s*\{\s*this\.setData\(\{ invCollapsed: !this\.data\.invCollapsed \}\);/, '存在 toggleInv 方法');
must(mineJs, /txCollapsed: true/, 'data 含 txCollapsed（流水默认折叠，保持既有行为）');
must(mineWxml, /bindtap="toggleInv"/, '邀请函标题绑定 toggleInv');
must(mineWxml, /\{\{invCollapsed\?'▸ 展开':'▾ 收起'\}\}/, '邀请函箭头随状态变化');
must(mineWxml, /wx:if="\{\{!invCollapsed\}\}"/, '邀请函列表由 invCollapsed 控制显隐');
must(mineWxml, /bindtap="toggleTx"/, '流水的折叠入口仍在');
must(mineWxml, /wx:if="\{\{inviteTotal===0\}\}"[\s\S]{0,300}?暂无邀请函/, '邀请函为空时说明常显（列表与说明分离）');

console.log('\n== 一致性：两端折叠交互同构 ==');
ok(/▸ 展开/.test(player) && /▸ 展开/.test(mineWxml), '两端都用「▸ 展开 / ▾ 收起」文案');
ok(/▾ 收起/.test(player) && /▾ 收起/.test(mineWxml), '两端都有「收起」态文案');

// 门店资产区：门店一多会撑长「我的」页，两端统一收敛为「默认只展示当前门店一行 + 切换门店弹层」。
console.log('\n== 门店资产区：两端都「收起」（默认只展示当前门店，全部门店放弹层）==');
must(player, /list\.find\(x => x\.storeId === cur\) \|\| list\[0\]/, '网页端门店区仅取「当前门店」一条渲染');
must(player, /切换门店（\$\{list\.length\}）/, '网页端入口是「切换门店(N)」按钮（不铺开全部门店）');
must(player, /function showStorePicker\(\)/, '网页端有门店切换弹层');
must(player, /max-height:52vh;overflow-y:auto/, '网页端弹层内门店列表可滚动（门店再多也不撑页面）');
must(mineJs, /currentStore: null/, '小程序 data 含 currentStore（当前门店）');
must(mineJs, /_resolveCurrentStoreId\(list\)/, '小程序：当前门店解析（本地记忆 → 总店 → 第一家，与 web 同规则）');
must(mineJs, /async pickStore\(e\)/, '小程序：pickStore 切换门店方法存在');
ok(/pickStore[\s\S]{0,700}?await this\.load\(\)/.test(mineJs), '小程序：切店后重新请求服务端（不复用旧缓存渲染别店资产）');
ok(/STORE_KEY[\s\S]{0,400}?club_player_store/.test(mineJs), '小程序：当前门店本地持久化（与 web 端同语义）');
must(mineWxml, /<block wx:if="\{\{currentStore\}\}">/, '小程序门店区默认只渲染当前门店一行');
must(mineWxml, /(?:bind|catch)tap="openStorePicker"/, '小程序门店区有「切换门店」入口');
must(mineWxml, /wx:if="\{\{showStorePicker\}\}"/, '小程序有门店切换弹层');
must(mineWxml, /scroll-view scroll-y[\s\S]{0,400}?wx:for="\{\{storeAssets\}\}"/, '小程序：全部门店列表在弹层内（可滚动），不在页面上铺开');

// 长店名与「总店」标记：主店名称建店时已自动带「（总店）」后缀，若再叠加一个「总店」标就是重复；
// 且长名与右侧按钮抢宽度会被挤压/换行。两端统一为「剥掉后缀 + 独立标记 + 单行省略」。
console.log('\n== 门店名：不重复标「总店」、长名不挤压（两端同构）==');
const playerCss = read('css/player.css');
const mpWxss = read('wechat-poker/app.wxss');
must(player, /function storeDisplayName\(name\)/, '网页端有 storeDisplayName（剥掉名称里已有的「（总店）」）');
must(mineJs, /function storeDisplayName\(name\)/, '小程序有 storeDisplayName（同规则）');
ok(/\[（\(\)\]\s\*/.test(player) === false || /\[（\(\\s\*总店\\s\*\[\)）\]/.test(player), '网页端剥后缀的正则覆盖全角/半角括号');
must(mineJs, /displayName: storeDisplayName\(/, '小程序把 displayName 预计算进 storeAssets（WXML 不做正则）');
ok(!/storeName\}\}\{\{currentStore\.isMain \? '（总店）'/.test(mineWxml), '小程序不再「名称 +（总店）」叠加（改由独立「总店」标承担）');
ok(!/escapeHtml\(s\.storeName \|\| s\.storeId\)\}\$\{s\.isMain/.test(player), '网页端不再在名称后叠加「总店」文字（改为独立标记）');
must(player, /class="store-nm"/, '网页端门店名走 .store-nm（单行省略）');
must(mineWxml, /class="store-nm"/, '小程序门店名走 .store-nm（单行省略）');
ok(/\.store-nm\s*\{[^}]*text-overflow:\s*ellipsis/.test(playerCss), 'player.css：.store-nm 单行省略号');
ok(/\.store-nm\s*\{[^}]*text-overflow:\s*ellipsis/.test(mpWxss), 'app.wxss：.store-nm 单行省略号');
ok(/\.store-badge\s*\{[^}]*flex:\s*none/.test(playerCss), 'player.css：「总店/当前」标记 flex:none（不被压缩）');
ok(/\.store-badge\s*\{[^}]*flex:\s*none/.test(mpWxss), 'app.wxss：「总店/当前」标记 flex:none（不被压缩）');
ok(/\.store-switch-btn\s*\{[^}]*flex:\s*none/.test(playerCss), 'player.css：切换按钮 flex:none（不被压缩）');
ok(/\.store-switch-btn\s*\{[^}]*flex:\s*none/.test(mpWxss), 'app.wxss：切换按钮 flex:none（不被压缩）');
ok(/\.store-row-sub\s*\{[^}]*white-space:\s*nowrap/.test(playerCss), 'player.css：余额/门票行不换行（窄屏不出现「门票」被拆行）');
ok(/\.store-row-sub\s*\{[^}]*white-space:\s*nowrap/.test(mpWxss), 'app.wxss：余额/门票行不换行');

console.log(`\n== 结果：${pass} 通过 / ${fail} 失败 ==`);
process.exit(fail ? 1 : 0);
