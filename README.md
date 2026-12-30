# 塔罗对战 · 网页联机版（Tarot Fight Web）

> 原本是应用于 qqbot 的塔罗对战小游戏，现已搬至浏览器：**2~4 人免注册网页联机卡牌对战**（支持 PvP 混战、单机人机与 PvE 双地图合作冒险「港口 / 失时钟楼」）。
> **零第三方 npm 依赖**（纯原生 Node.js >=18 + 原生 ESM 前端），支持本地局域网、Cloudflare 临时隧道及 Docker / Google Cloud Run 部署。

---

## 1. 架构与引擎同步说明

网页版与上级目录 `../qqbot-tarot` **共享同一份模块化规则引擎**（`server/engine/` 下的 6 个文件：`tarot.js`、`tarot-data.js`、`tarot-hooks.js`、`tarot-pve.js`、`tarot-render.js`、`tarot-media.js` 均为原样同步副本）。网页端通过 `server/adapter.js` 伪造轻量的命令上下文驱动引擎，并把内部状态序列化为面向每个玩家独立视角的 JSON，再经由 **SSE（自动降级为带版本号 `rev` 的轮询）** 实时推送给浏览器。

- **规则修改约定**：若在完整工作区（`D:\AIBot`）开发，所有规则/数值修改均在 `../qqbot-tarot/` 完成，然后运行：
  ```powershell
  npm run sync          # 等价于 node sync-engine.mjs
  ```
- **卡面同步约定**：仓库内置了压缩后的 `arcana/med/` 与 `arcana/thumb/`（约 3.7 MB），可直接独立构建容器；更新上游 `../arcana/` 后运行：
  ```powershell
  npm run sync:arcana   # 等价于 node sync-arcana.mjs
  ```
- **完整工作区总览**：参见上级目录 [`../README.md`](../README.md)。

---

## 2. 快速开始

### 本地 / 局域网运行

双击 `start.cmd`，或命令行运行：

```powershell
chcp 65001          # Windows cmd 下切换 UTF-8 防中文乱码
node server/server.js
# 或 npm start
```

默认监听 `HOST=::`（IPv4/IPv6 双栈）、`PORT=8787`。启动后会打印本机与局域网访问地址，同一 WiFi 下手机/电脑打开即可联机。

> `start.cmd` 与 `start-public.cmd` 必须保持 **ASCII + CRLF**（避免 cmd.exe 吞字符或代码页乱码），中文提示由 Node 打印。

### 临时公网联机（Cloudflare Quick Tunnel）

无需公网 IP 或路由器端口映射：

1. 直接双击 **`start-public.cmd`**（若 8787 未启动会自动拉起游戏服务，再调用 `bin/cloudflared.exe` 建立出站隧道）。
2. 等待 3~5 秒，公网地址 `https://xxxx.trycloudflare.com` 会自动复制到剪贴板并写入 `data/public-url.txt`。
3. 网页首页与大厅的「复制链接」会自动优先使用该公网地址。关闭窗口后隧道断开并自动删除 `public-url.txt`。

> 若需固定域名，建议使用 Cloudflare Named Tunnel + Zero Trust Access。

### Docker / Google Cloud Run 部署

本目录已包含 [`Dockerfile`](Dockerfile)（`node:22-alpine`，非 root `node` 用户，零外部依赖）：

```bash
docker build -t tarot-web .
docker run -p 8080:8080 tarot-web
```

- 容器默认环境变量：`NODE_ENV=production`、`HOST=0.0.0.0`、`PORT=8080`（适配 Cloud Run 注入的 `PORT`）。
- 仅打包 `package.json`、`server/`、`public/`、`arcana/`；`bin/`、`data/`、测试脚本与 `.cmd` 均在 `.dockerignore` 中排除。
- 存档写入容器内 `/app/data/tarot/rooms.json`（随实例重启清空，适合轻量无账号对局）。

---

## 3. 目录与模块说明

```text
tarot-web/
├─ server/
│  ├─ engine/               ← 引擎 6 模块副本（勿直接修改，走 sync-engine.mjs 同步）
│  │  ├─ tarot.js           核心战斗、回合流转与命令分发
│  │  ├─ tarot-data.js      数值与全量数据表
│  │  ├─ tarot-hooks.js     轻量事件钩子与圣遗物/词条注册表（肉鸽扩展底座）
│  │  ├─ tarot-pve.js       PvE 怪物、阶段、觉醒投票与意图/怪物回合
│  │  ├─ tarot-render.js    QQ Markdown 渲染与 PvE 结算排行
│  │  └─ tarot-media.js     QQ 媒体上传与指令面板 API（网页端不调用）
│  ├─ shared/index.js       桩模块（供引擎 import）
│  ├─ adapter.js            假上下文驱动引擎 + 视角序列化 + 串行锁 withRoomLock + 房间回收
│  ├─ rooms.js              内存房间登记（5 位房间码、token、rev 版本号、战报历史、SSE 连接）
│  ├─ bot.js                人机「命运人偶」（easy / normal / hard 一步前瞻）
│  └─ server.js             HTTP 静态托管 + REST API + SSE + 安全与性能加固
├─ public/
│  ├─ index.html            单页入口（静态资源带 ?v=pve16 缓存版本号，改前端发版记得递增）
│  ├─ app.js                前端状态机、增量 DOM 渲染、飘字、弹窗图鉴、SSE+轮询双通道
│  └─ style.css             桌面端与移动端响应式样式
├─ arcana/{med,thumb}/      22 张大阿卡纳压缩卡面（服务端自动按 thumb/med/原图回退）
├─ data/                    运行时存档与日志（.gitignore）
├─ bin/cloudflared.exe      本地隧道二进制（.gitignore）
├─ Dockerfile / .dockerignore / package.json
├─ start.cmd / start-public.cmd / tunnel.mjs
├─ sync-engine.mjs / sync-arcana.mjs
└─ verify.mjs / ui-test.mjs 端到端测试（105 项）与前端渲染冒烟测试（142 项）
```

### 服务端安全与工程特性（`server/server.js` & `adapter.js`）

- **实时通道双保险**：默认走 SSE（`/api/events`，25s 心跳防断连）；若被代理缓冲（如 Cloudflare Tunnel）导致 2.5 秒未收到推送，前端自动降级为 1.2 秒一次的增量轮询（`/api/state?since=<rev>`，未变更返回 `unchanged: true`），切回标签页立即补拉。
- **并发与存储安全**：所有对 `rooms.json` 的读写复合操作统一经过全局串行锁 `withRoomLock` / `runEngineLocked`，并采用 `.tmp` + `renameSync` 原子写盘。
- **Web 安全加固**：全响应带 `X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`，HTML 带严格 `Content-Security-Policy`；同源 POST 校验；单 IP 建房速率限制（非本机 30/min，本机 120/min）；单 IP SSE 并发上限 40；静态资源支持内存 gzip 缓存与 ETag/304；严禁客户端伪造 `bot-` 前缀 token。
- **信息隔离与防作弊**：大牌被遮蔽（盲人/迷雾）或盲人命运之轮时，服务端对本人及未入座观战者同时隐藏真实牌面；困难人机在此状态下也会跳过前瞻模拟。
- **自动房间回收**：启动时及每 10 分钟扫描一次，清理超过 `ROOM_TTL_MINUTES`（默认 120）无活动且无在线对局的房间（已结束房间即使开着页面也会回收），同时控制总房间数不超过 `MAX_ROOMS`（默认 200），并立即清理人机模拟遗留的 `sim` 房间。

### API 接口一览

| 方法与路径 | 说明 |
|---|---|
| `GET /health` | 健康检查 `{ ok, rooms }` |
| `GET /api/meta` | 游戏元数据（卡牌/状态/角色/大牌多模式文案/PvE 地图/当前隧道地址） |
| `GET /api/state?code=&token=&since=` | 拉取当前视角状态与战报（支持 `since=rev` 跳过序列化） |
| `GET /api/events?code=&token=` | SSE 实时推送（`hello` / `state` / `log` / `gone`） |
| `GET /arcana/*` | 大阿卡纳卡面静态资源（7 天缓存，缺省自动回退） |
| `POST /api/create` | 创建 PvP 或 PvE 房间 |
| `POST /api/join` | 加入房间、用原 token 重连或以观战者身份进入 |
| `POST /api/action` | 执行白名单引擎指令（`a, r, p, done, pick, skill, deal, pour, char, start, giveup, awk, t, target, as, sel`） |
| `POST /api/solo` | 单机一键建房 + 添加 1~3 个人机 + 直接开局 |
| `POST /api/bot` | 等待阶段房主添加人机（PvP 上限 1，PvE 上限 3） |
| `POST /api/restart` | 局终保留原座位、模式与人机难度重开 |
| `POST /api/leave` | 等待阶段退出房间 |
| `POST /api/kick` | 房主移出指定座位玩家（对局中直接判负并推进回合，防挂机卡房） |

---

## 4. 玩法与功能概览

### PvP 混战（2~4 人）

- **回合流程**：格挡减半 → 抽 2 张小牌 → 抽 1 张大阿卡纳并公开 → 选正/逆位 → 出牌阶段（基础 2 张）→ 自动攻击目标。
- **选角色**：随机先后手，**后手先选**。16 位可选角色（含试验性 demo 角色「圣胎」，可按宿命双线转化为隐藏形态「天使」或「堕落天使」）+ 契约隐藏角色「恶魔」。
- **多人切换目标**：3~4 人局中可直接点击其他存活玩家卡片切换攻击目标（默认顺时针下一位）。
- **核心机制亮点**：
  - 22 张大阿卡纳全实装，32 种状态（20 正面 / 12 负面），19 种卡牌；
  - 星币每打 2 张 +2 伤，连续 2 个自己回合不打则加成 -1；
  - 盲人看不到大牌但能感知 4 类直觉标签（`⚔征伐 / 🛡守护 / 🃏织牌 / 🌀诡命`），大牌触发两次；
  - 游戏内随时可查「🃏 牌库（支持 PvP/PvE/觉醒切换）」「🧙 角色」「📖 词条」「❓ 规则」，点击任意玩家或怪物卡片可查看完整详情。

### PvE 冒险 · 港口（1~4 人合作）

- **三场连战**：码头水手 → 潮汐祭司 → Boss 港口主宰·铁锚巨像（65% / 35% 两阶段，35% 以下每回合行动两次）。怪物血量、攻击与回复/格挡随人数动态缩放，并实时展示「敌人意图」。
- **团队觉醒**：每击败一只小怪全员投票觉醒 1 张大牌（共 7 张可觉醒：愚者 / 皇后 / 皇帝 / 恋人 / 力量 / 命运之轮 / 正义）；新战斗开局将已觉醒牌保底洗入牌堆前 10 张；觉醒专属增益免疫 Boss「涤罪潮」。
- **PvE 专属改动**：权杖 3 格挡且圣杯/权杖可选队友；10 张大牌专属重做；小怪与 Boss 会塞废牌「浸水的货单」；换战仅保留血量与角色进度（保留恶魔交易牌，其余手牌/状态重置）；结算按 `伤害 + 承伤×0.8 + 格挡×0.8 + 治疗×1.2` 综合排行。

### 人机对手「命运人偶」

- 入口：首页「🤖 单机练习」、首页 PvE「单人 + 人机开打」（可选 1~3 人机）、大厅「🤖 添加人机」。
- 三档难度：**简单**（随机娱乐）、**普通**（贪心 ops 与手牌估值）、**困难**（克隆 `__sim_<pid>_<seq>` 临时房执行一步前瞻，实测单步 10~250ms）。

---

## 5. 环境变量与测试验证

### 环境变量

```powershell
$env:PORT=8787                  # 服务端口（默认 8787，容器默认 8080）
$env:HOST='::'                  # 监听地址（默认 ::，容器默认 0.0.0.0）
$env:DEV='1'                    # 开启详细日志与错误堆栈
$env:TAROT_DATA='D:\path\data'  # 自定义存档目录
$env:TAROT_ARCANA='D:\path\img' # 自定义卡面目录
$env:ROOM_TTL_MINUTES=120       # 房间闲置过期时间（分钟）
$env:MAX_ROOMS=200              # 房间数量上限
$env:BOT_DELAY_MS=900           # 人机思考延迟（测试用 0）
$env:BOT_DEBUG='1'              # 打印人机决策分数
```

### 运行测试（改动后必跑）

```powershell
node verify.mjs    # 105 项：端到端 API / SSE / 人机普通与困难 / PvE 港口 / 安全拦截 / gzip+ETag+304
node ui-test.mjs   # 142 项：Node vm + DOM 桩渲染全阶段、弹窗、PvE 交互、按钮处理与房间回收
```

若修改了上游引擎，还需在 `../qqbot-tarot` 运行 `node test-harness.mjs`（273 项）后再执行 `npm run sync`。

---

## 6. 已知限制

1. **无账号系统**：玩家身份依赖浏览器 `localStorage` 中的 token，换设备或清缓存会变为观战者；昵称不做唯一性校验。
2. **无回合超时**：挂机玩家可由房主点击其卡片上的 **✕** 移出（对局中直接判负并推进回合）防止卡房。
3. **无持久化回放**：战报仅在内存中保留最近 400 条；容器无外部挂载盘时，实例重启会重置房间存档。
4. **手牌默认公开**：延续原版桌面信息透明设计；如需隐藏对手手牌，可在 `server/adapter.js` 的 `publicPlayer()` 中按视角屏蔽 `p.hand`。
