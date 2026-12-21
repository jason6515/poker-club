/**
 * 通知（公告）富内容 回归守卫
 * ================================================
 * 覆盖：
 *   1. 素材上传：POST /api/admin/notice/upload（未登录 401 / 非法格式 400 / 空内容 400 / 成功返回 file.id+url）
 *   2. 素材读取：GET /api/notice-file/<id>（正确 Content-Type / 非法 id 400 / 不存在 404）
 *   3. 通知保存：images + attachments 往返一致；开启但完全无内容 → 400；
 *      /api/config 下发的素材 URL 自动带 API Key（便于 <img> 与小程序直接预览）
 *   4. 素材清理：通知里移除引用后，对应文件被删除（再访问 404）
 *   5. 各端静态守卫：
 *      - 后台：emoji 快捷条 / 粘贴上传 / 图片上传 / 附件上传 / 预览
 *      - 小程序：**共用公告弹层**（pages/notice/notice-popup.wxml + utils/notice-popup.js；
 *        保留换行 white-space:pre-wrap、图片 previewImage、附件 downloadFile+openDocument）
 *      - 四个 tab 页 <include> 同一份弹层 + @import 样式，并实现 openNotice/closeNotice/previewNoticeImage/openNoticeFile
 *      - app.js 用 getCurrentPages 直接在当前页弹（不 navigateTo，避免启动期路由竞态）
 *
 * 自带服务器（临时 DATA_DIR + 固定端口），可独立运行；run-all.sh 亦会调度。
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const PORT = parseInt(process.env.PORT || '19163', 10);
const BASE = `http://127.0.0.1:${PORT}`;

let pass = 0, fail = 0;
function ok(name, cond, detail) {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (detail !== undefined ? '  -> ' + JSON.stringify(detail) : '')); }
}
function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'poker-notice-')); }
function req(method, p, body, token, extraHeaders) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const r = http.request(`${BASE}${p}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
        ...(token ? { 'x-admin-token': token } : {}),
        ...(extraHeaders || {}),
      },
    }, (res) => {
      let buf = '';
      res.on('data', (c) => (buf += c));
      res.on('end', () => {
        let j; try { j = JSON.parse(buf); } catch { j = buf; }
        resolve({ status: res.statusCode, json: j, headers: res.headers, raw: buf });
      });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}
function waitServer() {
  return new Promise((resolve) => {
    const t = setInterval(async () => { try { const r = await req('GET', '/api/admin/status'); if (r.status === 200) { clearInterval(t); resolve(); } } catch (e) {} }, 400);
    setTimeout(() => { clearInterval(t); resolve(); }, 15000);
  });
}
const PNG_DATAURL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';

(async () => {
  const dataDir = tmpDir();
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ ticketPrice: 100, apiKey: '' }));
  const child = spawn(process.execPath, ['server/sync-server.js'], {
    cwd: ROOT,
    env: { ...process.env, DATA_DIR: dataDir, PORT: String(PORT), POKER_API_KEY_DISABLED: '1' },
    stdio: 'ignore', windowsHide: true,
  });
  try {
    await waitServer();
    const su = await req('POST', '/api/admin/setup', { username: 'admin', password: 'admin123' });
    const token = su.json.token;
    ok('管理员初始化成功', !!token, su.json);

    // ---------- 1. 素材上传 ----------
    console.log('=== 1. 素材上传（/api/admin/notice/upload）===');
    let r = await req('POST', '/api/admin/notice/upload', { kind: 'image', name: 'a.png', dataUrl: PNG_DATAURL });
    ok('未登录上传被拒（401）', r.status === 401, r.status);
    r = await req('POST', '/api/admin/notice/upload', { kind: 'image', name: 'a.png', dataUrl: 'data:text/plain;base64,aGk=' }, token);
    ok('image 类型非图片格式 → 400', r.status === 400, r.json);
    r = await req('POST', '/api/admin/notice/upload', { kind: 'image', name: 'a.png', dataUrl: 'not-a-dataurl' }, token);
    ok('非 dataURL → 400', r.status === 400, r.json);
    r = await req('POST', '/api/admin/notice/upload', { kind: 'image', name: 'a.png', dataUrl: 'data:image/png;base64,' }, token);
    ok('空内容 → 400', r.status === 400, r.json);
    r = await req('POST', '/api/admin/notice/upload', { kind: 'image', name: '海报.png', dataUrl: PNG_DATAURL }, token);
    ok('上传图片成功（200）', r.status === 200 && !!r.json.file, r.json);
    const img1 = r.json.file || {};
    ok('返回 file.id / url', !!img1.id && /^\/api\/notice-file\/nf/.test(img1.url || ''), img1);
    ok('图片 MIME 识别为 image/png', img1.mime === 'image/png', img1.mime);
    r = await req('POST', '/api/admin/notice/upload', { kind: 'file', name: '赛事规程.pdf', dataUrl: 'data:application/pdf;base64,JVBERi0xLjQK' }, token);
    ok('上传 PDF 附件成功', r.status === 200 && r.json.file.mime === 'application/pdf', r.json.file);
    const file1 = r.json.file || {};
    ok('中文文件名保留', file1.name === '赛事规程.pdf', file1.name);

    // ---------- 2. 素材读取 ----------
    console.log('=== 2. 素材读取（/api/notice-file/<id>）===');
    r = await req('GET', '/api/notice-file/' + img1.id);
    ok('图片可读取（200）', r.status === 200, r.status);
    ok('Content-Type 为 image/png', String(r.headers['content-type'] || '').indexOf('image/png') === 0, r.headers['content-type']);
    ok('图片为内联预览（inline）', String(r.headers['content-disposition'] || '').indexOf('inline') === 0, r.headers['content-disposition']);
    r = await req('GET', '/api/notice-file/' + file1.id + '?dl=1');
    ok('附件带 ?dl=1 时转为下载（attachment）', String(r.headers['content-disposition'] || '').indexOf('attachment') === 0, r.headers['content-disposition']);
    r = await req('GET', '/api/notice-file/../../etc/passwd');
    ok('非法文件标识被拒（400/403/404）', [400, 403, 404].includes(r.status), r.status);
    r = await req('GET', '/api/notice-file/nf_zzzzzzzz_zzzzzzzz');
    ok('不存在的素材 → 404', r.status === 404, r.status);

    // ---------- 3. 通知保存与下发 ----------
    console.log('=== 3. 通知保存 / 下发（含 API Key 的素材 URL）===');
    r = await req('POST', '/api/admin/notice', { notice: { enabled: true, title: '富文本公告', content: '第一行\n第二行 🎉', images: [img1], attachments: [file1] } }, token);
    ok('保存含图片与附件的通知（200）', r.status === 200, r.json);
    r = await req('GET', '/api/admin/notice', null, token);
    ok('回读 images 1 张', (r.json.notice.images || []).length === 1, r.json.notice);
    ok('回读 attachments 1 个', (r.json.notice.attachments || []).length === 1, r.json.notice);
    ok('正文换行与 emoji 原样保存', r.json.notice.content === '第一行\n第二行 🎉', r.json.notice.content);

    // 回归环境默认不自动生成 API Key（POKER_API_KEY_DISABLED=1），故显式设置一个以验证「素材 URL 带 key」
    // 设置 / 轮换 API 密钥属敏感操作：需先过超管身份验证取得一次性特权票据
    const { superTicketHeaders } = require('./lib-super-auth');
    const shKey = await superTicketHeaders(BASE, token);
    r = await req('POST', '/api/admin/api-key', { apiKey: 'notice-test-key-123' }, token, shKey);
    ok('设置 API Key 成功（用于验证素材 URL 鉴权）', r.status === 200 && r.json.apiKey === 'notice-test-key-123', r.json);

    r = await req('GET', '/api/config');
    const notice = r.json.notice || {};
    ok('/api/config 下发 images', (notice.images || []).length === 1, notice);
    ok('/api/config 下发 attachments', (notice.attachments || []).length === 1, notice);
    ok('下发素材 URL 带 apikey（客户端可直接预览）', /apikey=/.test((notice.images[0] || {}).url || ''), (notice.images[0] || {}).url);
    ok('下发正文含换行', String(notice.content || '').indexOf('\n') > 0, notice.content);

    r = await req('POST', '/api/admin/notice', { notice: { enabled: true, title: '', content: '', images: [], attachments: [] } }, token);
    ok('开启但完全无内容 → 400', r.status === 400, r.json);
    r = await req('POST', '/api/admin/notice', { notice: { enabled: true, title: '只有图', content: '', images: [img1], attachments: [] } }, token);
    ok('开启且仅图片（无文字）可保存', r.status === 200, r.json);

    // ---------- 4. 素材清理 ----------
    console.log('=== 4. 素材清理（移除引用后删文件）===');
    r = await req('POST', '/api/admin/notice', { notice: { enabled: true, title: 't', content: 'c', images: [], attachments: [] } }, token);
    ok('保存为无素材（200）', r.status === 200, r.json);
    r = await req('GET', '/api/notice-file/' + img1.id);
    ok('被移除的图片文件已清理（404）', r.status === 404, r.status);
    r = await req('GET', '/api/notice-file/' + file1.id);
    ok('被移除的附件文件已清理（404）', r.status === 404, r.status);

    // ---------- 5. 各端静态守卫 ----------
    console.log('=== 5. 后台 / 小程序静态守卫 ===');
    const readSrc = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
    const adminSrc = readSrc('js/admin.js');
    const appSrc = readSrc('wechat-poker/app.js');
    ok('后台含 emoji 快捷条（NOTICE_EMOJIS + insertNoticeEmoji）', /NOTICE_EMOJIS/.test(adminSrc) && /function insertNoticeEmoji/.test(adminSrc));
    ok('后台支持粘贴截图上传（onNoticePaste）', /function onNoticePaste/.test(adminSrc) && /clipboardData/.test(adminSrc));
    ok('后台支持选择图片 / 附件上传', /function uploadNoticeImage/.test(adminSrc) && /function uploadNoticeFile/.test(adminSrc) && /function uploadNoticeAsset/.test(adminSrc));
    ok('后台调用上传接口', /\/api\/admin\/notice\/upload/.test(adminSrc));
    ok('后台保存时提交 images / attachments', /images: _noticeImages, attachments: _noticeAttachments/.test(adminSrc));
    ok('后台提供弹窗效果预览', /function previewNotice/.test(adminSrc));
    ok('后台正文区提示支持换行与 emoji', /支持换行与 emoji/.test(adminSrc));

    ok('app.js 弹公告用 getCurrentPages 找当前页（不 navigateTo，避免启动期路由竞态）',
      /getCurrentPages\(\)/.test(appSrc) && /showNoticePopup/.test(appSrc) && !/navigateTo\(\{\s*\n\s*url: '\/pages\/notice\/notice'/.test(appSrc.split('tryPopup')[0] || appSrc));
    ok('app.js 空通知不弹（hasNotice）', /hasNotice/.test(appSrc));
    ok('app.js 启动窗口判断在等配置之前（网络慢也能弹）',
      /const launchedAt = Number\(this\.globalData\.launchAt\)/.test(appSrc)
      && appSrc.indexOf('launchedAt && Date.now() - launchedAt > 8000') < appSrc.indexOf('await this._configReady'));
    // 相对 URL 补全：小程序 image/downloadFile 不支持相对路径（会误解析到渲染层自身地址）
    const reqSrc = readSrc('wechat-poker/utils/request.js');
    ok('request.js 提供 absUrl（相对路径补全为服务器绝对地址）',
      /function absUrl/.test(reqSrc) && /module\.exports[\s\S]*absUrl/.test(reqSrc));
    ok('request.js 记录实际连通的主机（备用地址切换后仍正确）', /activeHost = hosts\[idx\]/.test(reqSrc));
    ok('公告弹层工具用 absUrl 补全图片/附件 URL', /absUrl\(x\.url\)/.test(readSrc('wechat-poker/utils/notice-popup.js')));

    // 共用弹层：四个 tab 页 <include> 同一份 notice-popup.wxml，样式各自 @import
    for (const p of ['events', 'rank', 'history', 'mine']) {
      const json = readSrc(`wechat-poker/pages/${p}/${p}.json`);
      const wxml = readSrc(`wechat-poker/pages/${p}/${p}.wxml`);
      const js = readSrc(`wechat-poker/pages/${p}/${p}.js`);
      const wxss = readSrc(`wechat-poker/pages/${p}/${p}.wxss`);
      ok(`${p} 页引入共用公告弹层（include，不用自定义组件）`, /<include src="\/pages\/notice\/notice-popup\.wxml" \/>/.test(wxml));
      ok(`${p} 页引入共用公告弹层样式（@import）`, /@import "\/pages\/notice\/notice-popup\.wxss";/.test(wxss));
      ok(`${p} 页实现 openNotice / closeNotice / previewNoticeImage / openNoticeFile`,
        /openNotice\s*\(/.test(js) && /closeNotice\s*\(/.test(js)
        && /previewNoticeImage\s*\(/.test(js) && /openNoticeFile\s*\(/.test(js));
      ok(`${p} 页 _popNotice 带 busy 守卫（有弹层打开就不叠加公告）`,
        /const busy = Object\.keys\(d\)\.some\(k => k\.indexOf\('show'\) === 0 && d\[k\] === true\)/.test(js));
      ok(`${p} 页未再注册 notice-popup 自定义组件`, !/notice-popup/.test(json));
    }
    ok('「我的」页公告按钮固定 manual（没有公告也弹空态）', /openNotice\(\) \{ noticePopup\.show\(this, \{ manual: true \}\)/.test(readSrc('wechat-poker/pages/mine/mine.js')));

    const npWxml = readSrc('wechat-poker/pages/notice/notice-popup.wxml');
    const npJs = readSrc('wechat-poker/utils/notice-popup.js');
    const npWxss = readSrc('wechat-poker/pages/notice/notice-popup.wxss');
    ok('共用弹层渲染正文 / 图片 / 附件', /np-content|np-text/.test(npWxml) && /np-imgs/.test(npWxml) && /np-files/.test(npWxml));
    ok('共用弹层正文保留换行（white-space:pre-wrap）', /white-space:\s*pre-wrap/.test(npWxss));
    ok('共用弹层遮罩盖住自定义 tabBar（z-index 高于 150）', /z-index:\s*999/.test(npWxss));
    ok('共用弹层图片点击调用 wx.previewImage', /wx\.previewImage/.test(npJs));
    ok('共用弹层附件预览走 downloadFile + openDocument（临时文件用户不可见，不落下载目录）', /wx\.downloadFile/.test(npJs) && /wx\.openDocument/.test(npJs));
    ok('共用弹层 openDocument 显式传 fileType（开发者工具兼容）', /fileType:\s*fileType/.test(npJs));
    ok('共用弹层提示为「预览」语义（无「下载失败」措辞）', /正在打开/.test(npJs) && !/下载失败/.test(npJs));
    ok('共用弹层附件带 showMenu（可转发 / 其它应用打开）', /showMenu:\s*true/.test(npJs));
    ok('共用弹层按扩展名给出文件图标', /iconOf/.test(npJs));
    ok('共用弹层没有公告时显示空态（按钮点了有反馈）', /当前没有公告/.test(npWxml) && /noticeEmpty/.test(npWxml));
    ok('共用弹层开关走 applySheet（自动隐藏 tabBar）', /applySheet/.test(npJs));

    // ---- 6. web 端（player.html）注册用户通知弹窗（与小程序口径一致）----
    const playerSrc = readSrc('js/player.js');
    ok('web 端实现 maybeShowNotice（登录后拉 /api/config 判断）',
      /async function maybeShowNotice/.test(playerSrc) && /api\('\/api\/config'\)/.test(playerSrc));
    ok('web 端仅注册用户（已登录 token）弹窗', /if \(!token\) \{ noticeAbandoned = true; return; \}/.test(playerSrc));
    ok('web 端开关关闭 / 未开启不弹', /if \(!n \|\| !n\.enabled\) return;/.test(playerSrc));
    ok('web 端每次打开页面只弹一次（noticeAbandoned 占位）', /noticeAbandoned = true; \/\/ 先占位/.test(playerSrc));
    ok('web 端用户一操作就放弃（绝不插队）', /noticeUserActed \|\| anyPlayerModalOpen\(\)/.test(playerSrc));
    ok('web 端正文保留换行（white-space:pre-wrap）', /white-space:pre-wrap/.test(playerSrc));
    ok('web 端渲染图片（点击灯箱预览）', /previewNoticeImage/.test(playerSrc) && /noticeFileIcon|fmtNoticeSize/.test(playerSrc));
    // 预览不下载：附件不允许 download 语义，PDF 弹窗内嵌 iframe 预览
    ok('web 端附件不含 download 属性（不提供下载）', !/download=/.test(playerSrc));
    ok('web 端附件点击走 previewNoticeFile（PDF 弹窗内嵌 iframe 预览）',
      /function previewNoticeFile/.test(playerSrc) && /<iframe src=/.test(playerSrc));
    ok('web 端附件行文案为「点击预览」（无下载字样）', /点击预览/.test(playerSrc) && !/点击下载/.test(playerSrc));
    ok('web 端标题带 📢 且弹「我知道了」', /📢 /.test(playerSrc) && /我知道了/.test(playerSrc));
    ok('web 端四个登录入口（登录/注册/邮箱码/扫码）均已挂钩',
      (playerSrc.match(/maybeShowNotice\(\);/g) || []).length >= 5);
    ok('web 端 previewNoticeImage/previewNoticeFile 均已导出 PlayerApp（内联 onclick 可用）',
      /window\.PlayerApp = PlayerApp/.test(playerSrc) && /\n {4}previewNoticeImage,/.test(playerSrc) && /\n {4}previewNoticeFile,/.test(playerSrc));

    console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  } finally {
    try { child.kill(); } catch (e) {}
  }
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('测试异常：', e); process.exit(1); });
