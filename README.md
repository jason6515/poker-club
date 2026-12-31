# 德州扑克俱乐部管理系统（Poker Club）

面向德州扑克俱乐部的赛事管理 + 大屏展示 + 选手端 + 多门店资产账务系统，包含管理后台、用户 Web 端、大屏端、微信小程序以及局域网同步服务端，并可打包为 Windows 单文件程序。

## 功能概览

- **赛事管理**：日赛 / 周赛 / 大师赛 / 娱乐赛（含各玩法）/ 月赛 / 冠军赛 / 邀请赛；盲注结构、奖励圈、自定义积分、赛季与排行榜
- **报名与票券**：门票由余额兑换；月赛扣月票、冠军赛扣冠军卡、邀请赛验证邀请函；免票白名单按赛事类型免报名门票
- **现场执行**：大屏展示、盲注倒计时、随机抽座与并桌、Rebuy / Addon、淘汰与结算、颁奖页
- **多门店与账务**：分店资产、统一流水台账、充值订单、财务报表、操作日志、备份恢复
- **多端一致**：管理后台（`/admin`）、选手端 Web（`/`）、大屏（`/screen.html`）、微信小程序（`wechat-poker/`）
- **同步服务**：Node.js HTTP + WebSocket，局域网多设备实时同步，支持 API Key 网关与邮件通知

## 目录结构

```
index.html / admin.js      管理后台入口与逻辑
player.html / player.js    选手端 Web
screen.html / screen.js    大屏展示
css/  js/                  前端样式与核心逻辑（store.js 为本地数据层）
server/                    同步服务端（sync-server.js）与盲注/报表模块
wechat-poker/              微信小程序工程
build/                     Windows exe / 安装包构建脚本、托盘与图标资源
tests/                     回归测试与验收脚本（含压测）
docs/                      产品文档与使用手册
```

## 快速开始

环境要求：Node.js 22+。

```bash
npm install
npm start
```

默认监听 80 端口（可用 `PORT` 环境变量覆盖）。启动后：

- 选手端：`http://127.0.0.1/`
- 管理后台：`http://127.0.0.1/admin`
- 大屏：`http://127.0.0.1/screen.html`

首次启动会自动创建数据目录与初始化管理员账号，数据默认位于 `DATA_DIR`（未设置时为 `server/data/`，桌面安装版为 `%LOCALAPPDATA%\PokerClub\data`）。

> 数据目录、备份目录、`dist/` 与 `node_modules/` 已加入 `.gitignore`，仓库中不包含真实用户数据、密钥和可执行文件。

## 测试

```bash
# 全量回归（自选一个未占用端口）
bash tests/run-all.sh 19324

# 或使用 Node 入口
node tests/run-all-node.js 19324
```

运行需要服务端的测试前，建议设置：

```bash
export POKER_API_KEY_DISABLED=1
export POKER_CONFIG_AUTH_DISABLED=1
```

专项示例：

```bash
node tests/verify-whitelist.js
node tests/verify-load-stress.js
node wechat-poker/tools/verify.js
```

## 打包 Windows 可执行程序

```bash
bash build/_repack.sh
node tests/verify-exe-build.js dist/PokerClub.exe 19325
```

产物位于 `dist/`：

- `PokerClub.exe`：主程序（GUI）
- `PokerClub-debug.exe`：调试变体（保留控制台）
- `PokerClub-Setup.exe`：安装程序

## 微信小程序

`wechat-poker/` 为独立小程序工程，需使用微信开发者工具导入并上传发布；小程序不会被打包进 Windows exe。

## 双端同步推送（GitHub + Gitee）

本地仓库已配置 `github`、`gitee` 与合并远程 `all`，当前分支一次推送两端：

```bash
git push all
```

也可以使用脚本（等价）：

```bash
bash scripts/push-all.sh
```

Windows 下可运行 `scripts\push-all.bat`。

重新克隆后如需恢复这套配置：

```bash
git remote add github https://github.com/jason6515/poker-club.git
git remote add gitee https://gitee.com/jasonzhong1996/poker-club.git
git remote add all https://github.com/jason6515/poker-club.git
git remote set-url --add --push all https://github.com/jason6515/poker-club.git
git remote set-url --add --push all https://gitee.com/jasonzhong1996/poker-club.git
git config remote.all.push 'refs/heads/*:refs/heads/*'
```

## 文档

- `docs/产品文档.md`：完整业务规则与产品设计
- `docs/使用手册.md`：管理员与选手使用说明
