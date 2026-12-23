---
name: tk-workbench
description: 在本地一键部署 TK（TikTok）多账号隔离工作台：多国独立代理出口、浏览器指纹隔离、养号与视频自动发布，带网页控制台。自带环境体检与依赖清单。当用户要把这个工作台装到新电脑、迁移环境、或搭建 TikTok 矩阵号工作台时使用。
version: 1.2.0
---

# TK 多账号隔离工作台 · 部署与使用

这是一个**本地运行的 Web 应用**（Node.js + Express + Playwright），不是云端服务。
装好之后在浏览器打开 `http://localhost:7788` 使用，数据全部留在本机 `data/` 目录。

**一句话原理**：一个账号 = 一个独立浏览器 Profile（cookie/指纹）+ 一条独立代理出口（国家 IP）。
进程级代理，不是系统 VPN，所以十几个国家的账号可以同时在线，互不干扰。

> 本包**不含任何登录态、账号、代理凭据**。`data/profiles/` 是 cookie 仓库，
> 只会留在安装它的那台机器上。换机器必须重新登录，这是设计要求，不是缺陷。

**第一次上手先看同目录的 `00-START-HERE.md`（60 秒版），依赖细节看 `PREREQUISITES.md`。**


---

## 一、给 Agent 的部署步骤（照做即可）

### 0. 先体检，再动手

```bash
node doctor.mjs          # 只读检查；缺什么会直接列出下载地址和安装命令
node doctor.mjs --json   # 给程序读：{ ready, blocking[], warnings[], checks[] }
```

体检会分五组打勾：运行环境 / 依赖 / 代理转换 / 数据与端口 / 网络。符号含义：

- `✓` 已就绪；`○` 还没装但安装脚本会自动装（npm 依赖、Chromium 通常就是这个状态，**不是问题**）；
  `!` 可选优化；`✗` 必须处理。

三种结论：

- `✓ 环境就绪，可以安装`（退出码 0）→ 直接跑第 1 步。
- `✗ 还不能装`（退出码 1）→ 有**阻断项**，99% 是没装 Node 或版本 < 18。按报告给的链接装，
  **装完重开终端**（Windows 上旧版本 node 可能还排在 PATH 前面，用 `where node` 确认）。
- `! 可以启动，但有功能缺失`（退出码 2）→ 通常是缺 sing-box，只影响 `ss://` `tuic://` 链接转换，可以先装。

唯一需要人工装的系统软件是 **Node.js 20 / 22 LTS**（https://nodejs.org/zh-cn/download）。
其余 npm 依赖、Chromium 内核、sing-box 都由脚本自动装。完整清单与离线部署方案见 `PREREQUISITES.md`。

### 0.1 安装路径

放在用户目录下，例如 `~/tk-workbench`（Windows：`C:\Users\<用户名>\tk-workbench`）。
**避开 OneDrive / 坚果云 / iCloud / 百度网盘等同步目录** —— 同步盘会锁住 Chromium 的 Profile 文件，
浏览器直接起不来，且报错信息完全不指向这个原因。体检里「安装路径」一项会专门检查这点。


### 1. 执行安装脚本（幂等，可重复跑）

三平台通用：

```bash
node setup.mjs            # 安装
node setup.mjs --smoke    # 安装并验证服务能起来（临时占 7799 端口）
```

平台入口（效果相同，只是帮你检查了 node 在不在）：

```powershell
# Windows
powershell -ExecutionPolicy Bypass -File install.ps1
```

```bash
# macOS / Linux
chmod +x install.sh && ./install.sh
```

脚本完成 6 步：Node 版本检查 → `npm ci` → 下载 Playwright Chromium（约 120MB）
→ 下载 sing-box 到 `tools/`（用于代理链接转本地出口）→ 初始化 `data/` → 冒烟测试（可选）。

可选参数：`--skip-browser`、`--skip-singbox`（已单独装过时跳过下载）、`--check`（等同 `doctor.mjs`）。

### 2. 启动

```bash
npm start                      # 默认 7788
PORT=7800 npm start            # 端口冲突时换端口
```

后台常驻（macOS / Linux）：

```bash
nohup npm start > data/logs/server.out 2>&1 &
```

Windows 建议直接开一个终端窗口跑 `npm start`，或 `Start-Process node -ArgumentList 'server/index.js'`。

启动成功的标志：终端打印 `TK 工作台已启动:  http://localhost:7788`，
`curl http://localhost:7788/api/state` 返回 JSON（`accounts` 为空数组是正常的）。

### 3. 首次使用（必须按这个顺序，否则指纹与 IP 会对不上）

1. **新建账号**：填名称（自己认得出即可，如 `US-母婴-01`），选国家。
   国家决定时区、语言、UA、经纬度 —— 选错等于白养，这是整个隔离的地基。
2. **准备代理**：用户提供代理，格式支持
   `http://user:pass@1.2.3.4:8080`、`socks5://...`、`1.2.3.4:8080:user:pass`、
   以及 `ss://` / `tuic://` / `vless://` / `vmess://` / `trojan://` / `hysteria2://` 分享链接、Base64 订阅链接。
3. **转换出口**：把上面任意一种链接贴进工作台的「代理链接」输入框 → 解析 →
   选中节点 → 生成 `http://127.0.0.1:120xx` 这条本地出口 → 填进账号的代理地址。
   （命令行等价物：`POST /api/proxy/resolve`，body `{ "link": "ss://..." }`，
   返回 `{ nodes: [...], converter: { proxy: "http://127.0.0.1:12002" } }`。）
4. **登录**：点「打开」启动该账号浏览器 → 扫码，或点「密码登录」走邮箱+密码表单。
   一个号登录成功后，Profile 会一直保留登录态，下次打开免登录。
5. **出口自检**：点「自检」，检查出口 IP 国家 / 时区 / 语言 / WebGL / WebRTC 是否自洽。
   `ok: true` 才算这个号的环境可用。自检会顺带判断 IP 是不是机房 IP。
6. **发布**：上传视频 → 填文案 → 选账号 → 发布。失败会自动截图，日志在 `data/logs/`。
7. **定时任务**：账号矩阵下方的「定时任务」面板 → 新建 → 选账号 + 上传视频 + 文案 + 执行时间 +
   重复方式（仅一次 / 每天同一时间）。到点自动走同一条发布链路，可暂停、启用、立即执行、删除。
   接口：`POST /api/schedules`、`PATCH /api/schedules/:id`（`{enabled|at|repeat|caption}`）、
   `POST /api/schedules/:id/run`、`DELETE /api/schedules/:id`，调度器每 15 秒扫一次。

  定时发布的前提是**这台机器开机、不休眠、`npm start` 在跑**。错过处理：每天任务顺延到下一次；
   一次性任务迟到 30 分钟内照发，超过则标记「已跳过」不补发（避免开机后连发一串）。

优先级提醒：**住宅代理 > 4G 代理 > 静态住宅 ISP >>> 机房/VPS**。
用机房 IP 养号，指纹做得再干净也会被 ASN 层识别。自检里出现「属于机房或 VPS」的提示就要换。

---

## 二、被问到最多的事

**Q：能不能把这台机器已经登录好的号搬到新电脑？**
不能，也不建议。`data/profiles/` 里有 cookie 和本地存储，拷过去等于异地登录 + 设备突变，
大概率触发验证甚至封号。正确做法是新机器重新扫码登录一次。

**Q：能不能同时开很多号？**
可以，每个号一个 Chromium 实例 + 一条代理。同时开 10 个大约吃 4–6GB 内存。
建议按需开，养号任务会自动排队。

**Q：为什么必须一条代理一个国家？**
同一 IP 挂多个号是最典型的关联特征。一个号一条出口，长期固定，不要频繁换。

**Q：发布失败怎么办？**
看 `data/logs/` 里的失败截图，能直接看到卡在哪一步。
TikTok 创作者中心改版会导致选择器失效，改 `server/publisher.js` 里的选择器即可
（主按钮 `data-e2e="post_video_button"`，文字随语言变化）。

---

## 三、目录结构

```
tk-workbench/
├── 00-START-HERE.md      ← 60 秒上手（三步 + 体检报告怎么读）
├── PREREQUISITES.md      ← 依赖清单：每项为什么需要、怎么装、缺了会怎样、离线部署
├── SKILL.md              ← 本文件（完整手册）
├── AGENT-PROMPT.txt      ← 可以直接粘给另一个 Agent 的一段指令
├── doctor.mjs            ← 环境体检（只读，支持 --json）
├── setup.mjs             ← 部署脚本主体（幂等）
├── install.ps1 / install.sh
├── MANIFEST.txt          ← 文件清单 + 构建时间
├── README.md             ← 设计说明（为什么这样做，踩过哪些坑）
├── package.json          ← 依赖：express / multer / playwright
├── server/
│   ├── index.js          ← API + 任务队列 + 定时调度
│   ├── store.js          ← JSON 数据层（data/db.json）
│   ├── browser.js        ← 浏览器实例、代理、出口自检
│   ├── fingerprint.js    ← 国家画像 + 种子确定性指纹
│   ├── proxyimport.js    ← 代理链接解析 + sing-box 转本地端口
│   ├── publisher.js      ← 创作者中心上传与发布
│   ├── warmup.js         ← 养号动作脚本
│   └── hosting.js        ← 机房 / 住宅 IP 判定
├── public/               ← 控制台前端（无框架，原生 JS）
├── tools/                ← 探测脚本 + sing-box 存放位置
├── verify-publish.js     ← 端到端链路验证（命令行）
└── data/                 ← 运行时生成，不入包
    ├── db.json           ← 账号、代理、发布记录、定时任务
    ├── profiles/         ← 登录态（私有，别外传）
    ├── videos/           ← 上传的视频
    └── logs/             ← 日志与失败截图
```

---

### 分发给另一台电脑

三种方式，按需要选：

| 方式 | 适合场景 | 做法 |
|---|---|---|
| **给包**（推荐） | 对方要独立运行、自己登录自己的号 | 把 zip 给对方，让他把 `AGENT-PROMPT.txt` 的内容粘给他的 Agent |
| **装成技能** | 对方也要长期用这套流程 | 把解压出来的 `tk-workbench/` 整个拷到该机 `~/.workbuddy/skills/` 下，`SKILL.md` 在根目录，会被当技能自动加载 |
| **不装，远程用** | 只是临时操作一下 | 不用装，两台机器同局域网时访问 `http://<本机局域网IP>:7788`。注意本应用**没有任何鉴权**，只在可信网络里这么干 |

无论哪种，**`data/` 都不要跟着传**。包里本来就没有，别手动补进去。

---

### 升级 / 迁移

- **只升级代码**：覆盖 `server/` `public/` `package*.json` 等文件，保留 `data/` 不动，然后 `npm install && npm start`。
- **换机器**：新机器解压新包 → 跑 `node setup.mjs` → 重新登录账号。**不要**把旧机器的 `data/` 搬过去，
  登录态与机器绑定，搬过去等于异地换设备，是账号风险最高的动作之一。
- **备份**：要备份就整个 `data/` 目录一起备，单独拿 `db.json` 或单独拿 `profiles/` 都会失配。

---

## 四、故障排查

| 现象 | 原因 / 处理 |
|---|---|
| **不知道缺什么** | 先跑 `node doctor.mjs`。五组逐项打勾，缺项直接给下载地址和命令；`--json` 可给程序读 |
| `npm start` 报 `fetch is not defined` / `Cannot find module 'node:...'` | Node 版本 < 18，装 20/22 LTS，装完重开终端 |
| `npm start` 报端口占用 | `PORT=7800 npm start` |
| 打开账号报 `Executable doesn't exist` | Chromium 没装：`npx playwright install chromium` |
| 代理链接解析报「找不到 sing-box」 | `node setup.mjs` 自动下载失败时，手动把 sing-box 放进 `tools/`，或设 `SINGBOX_PATH` |
| 浏览器能开但打不开 TikTok | 代理不通：先在终端 `curl -x http://127.0.0.1:12002 https://ipinfo.io/json` 验证 |
| 自检提示「属于机房或 VPS」 | 当前 IP 是机房 IP，换住宅代理。指纹层无法弥补 |
| 登录一直被要求验证 | 账号密码尝试次数是账号级的，换 IP 不清零。停 24h 再试，或换登录方式 |
| 上传后停在发布按钮 | 页面改版，检查 `server/publisher.js` 选择器；看 `data/logs/` 截图 |
| 定时任务到点没执行 | 依次查：服务是否在跑（`/api/state` 能否返回）、任务是否被暂停、电脑是否休眠、状态是否「已跳过」（迟到超 30 分钟） |
| 发出去但看不到 | 发布成功判定 + 内容页检索；新号可能有审核延迟 |

---

## 五、安全边界（务必遵守）

- 本应用只监听 `127.0.0.1` 使用，**不要**改成 `0.0.0.0` 暴露到公网 —— 它没有任何鉴权，
  谁连上谁就能操作你的 TikTok 账号。
- 不要把 `data/` 目录传到网盘、Git、聊天工具。里面有 cookie、代理密码、账号列表。
- 代理凭据只在用户自己的机器上保存，`data/db.json` 与 `data/proxy-import/` 都要当机密对待。
- 交付给别人时，只给这个包本身（不含 `data/`），让对方自己登录自己的号。
