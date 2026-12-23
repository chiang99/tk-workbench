# 前置依赖清单

目标机器上需要什么、怎么判断有没有、没有怎么装。**不想读文档就直接跑 `node doctor.mjs`**，它会把这里每一项都查一遍并给出命令。

---

## 一、必需项

| 组件 | 版本 / 体积 | 为什么需要 | 检测命令 | 装法 | 缺失表现 |
|---|---|---|---|---|---|
| **Node.js** | 18+，推荐 20 或 22 LTS（约 80 MB 磁盘） | 整个应用是 Node 程序，没有它什么都跑不了 | `node -v` | https://nodejs.org/zh-cn/download（Windows `.msi` / macOS `.pkg` / `brew install node`） | 命令不存在；或 `npm start` 报语法错误（Node 16 及以下不支持 `fetch`、`node:` 前缀） |
| **npm** | 随 Node 附带 v9+ | 装 express / multer / playwright 三个依赖 | `npm -v` | 随 Node 一起装，不用单独装 | `npm: command not found` → 重装 Node |
| **磁盘空间** | ≥ 2 GB 可用 | 依赖约 90 MB + Chromium 约 120 MB + 视频与 Profile | `node doctor.mjs` 会算 | 清理或换分区 | `npm ci` 中途 ENOSPC |
| **网络** | 能访问 npm 源 | 下载 npm 依赖 | `npm ping` | 国内建议 `npm config set registry https://registry.npmmirror.com` | `npm ci` 卡住或 ETIMEDOUT |
| **操作系统** | Windows 10/11、macOS 12+、主流 Linux（glibc） | 要跑 Chromium | — | — | — |

> **不需要**：Python、Git、Docker、MySQL/Redis、系统级 VPN/TUN 客户端、Chrome/Edge 浏览器（Chromium 由 Playwright 自带，不会动你日常用的浏览器）。
> 代理是**进程级**的，只作用于工作台启动的浏览器，不接管系统网络。

---

## 二、自动安装项（脚本会做，失败才需手动）

| 组件 | 体积 | 谁装 | 装在哪 | 失败时手动做 |
|---|---|---|---|---|
| **npm 依赖**（express / multer / playwright） | 约 90 MB | `setup.mjs` 跑 `npm ci` | `node_modules/` | 手动 `npm ci`；慢就换镜像 |
| **Chromium 内核** | 约 120 MB | `npx playwright install chromium` | Windows `%LOCALAPPDATA%\ms-playwright`；macOS `~/Library/Caches/ms-playwright`；Linux `~/.cache/ms-playwright` | 见下方「Chromium 装不上」 |
| **sing-box** | 约 45 MB（下载包约 15 MB） | 从 GitHub Releases 下载，解压到 `tools/` | `tools/sing-box.exe`（Windows）/ `tools/sing-box` | 手动下载 https://github.com/SagerNet/sing-box/releases 放进 `tools/`，或设 `SINGBOX_PATH` |

**sing-box 是可选的**：只影响 `ss://` `tuic://` `vless://` `vmess://` `trojan://` `hysteria2://` 这类分享链接一键转本地出口。
如果你手上的代理本身就是 `http://user:pass@ip:port` 或 `socks5://...`，没有 sing-box 也能正常用。

---

## 三、三个常见拦路石

### 1. Chromium 下载失败 / 卡在 0%

Playwright 的下载源在境外。换镜像后重试：

```powershell
# Windows PowerShell
$env:PLAYWRIGHT_DOWNLOAD_HOST="https://npmmirror.com/mirrors/playwright"
npx playwright install chromium
```

```bash
# macOS / Linux
export PLAYWRIGHT_DOWNLOAD_HOST=https://npmmirror.com/mirrors/playwright
npx playwright install chromium
```

### 2. Linux 上 Chromium 起不来（报 `libnss3.so` 之类）

```bash
sudo npx playwright install-deps chromium
# 或 Debian/Ubuntu 手动：
sudo apt-get install -y libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 libcups2 \
  libdrm2 libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 \
  libgbm1 libpango-1.0-0 libcairo2 libasound2
```

### 3. Node 版本太低

工作台用到了 `fetch`（Node 18+）和 `node:` 前缀。Node 16 及以下会在 `npm start` 直接崩。
升级到 20 或 22 LTS，装完**重开终端**（Windows 要确认 `where node` 指向新版本，旧版本可能还在 PATH 前面）。

---

## 四、目标机器完全没网怎么办（离线部署）

在**有网**的机器上准备一份自包含目录，再整个拷过去：

```bash
# 1) 依赖装进项目内
npm ci

# 2) Chromium 也装进项目内（关键：PLAYWRIGHT_BROWSERS_PATH=0）
#    Windows PowerShell: $env:PLAYWRIGHT_BROWSERS_PATH="0"; npx playwright install chromium
PLAYWRIGHT_BROWSERS_PATH=0 npx playwright install chromium

# 3) sing-box 放进去（可选）
#    从 https://github.com/SagerNet/sing-box/releases 下载对应平台压缩包，
#    把 sing-box.exe（Windows）/ sing-box（mac/linux）放进 tools/

# 4) 整个目录 + node_modules 一起打包拷走
```

到目标机器后 **不要**再跑 `npm ci`（会把项目内浏览器目录清掉），直接：

```bash
node doctor.mjs     # 应该全绿
npm start
```

注意：`node_modules` 里的原生模块与平台/架构绑定。Windows x64 → Windows x64 可以，跨平台（Win → mac）不行，得在目标平台重新 `npm ci`。

---

## 五、装完之后的自检顺序

```bash
node doctor.mjs                 # 1. 环境齐全
node setup.mjs --smoke          # 2. 服务能在 7799 端口起来并返回 /api/state
npm start                       # 3. 正式启动，打开 http://localhost:7788
```

三步都过了，剩下的就是业务配置：建账号 → 配代理 → 扫码登录 → 出口自检。见 `SKILL.md`。
