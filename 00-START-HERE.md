# 先读我 · 60 秒上手

这是一台**新电脑**上的部署包。工作台本身是一个本地 Web 应用，装完在浏览器打开 `http://localhost:7788` 用。

**包里没有任何账号、cookie、代理密码**。第一件事就是体检，看这台机器缺什么。

---

## 三步

```bash
# 1. 体检（只读，不装东西。有缺项会直接告诉你下载什么、跑什么命令）
node doctor.mjs

# 2. 安装（幂等，可以反复跑。自动装 npm 依赖 + Chromium + sing-box）
node setup.mjs

# 3. 启动
npm start
```

Windows 也可以走 PowerShell 入口，效果一样：

```powershell
powershell -ExecutionPolicy Bypass -File install.ps1 -Check   # 体检
powershell -ExecutionPolicy Bypass -File install.ps1          # 安装
```

macOS / Linux：

```bash
chmod +x install.sh && ./install.sh --check
./install.sh
```

---

## 体检报告怎么读

`node doctor.mjs` 会按「运行环境 / 依赖 / 代理转换 / 数据与端口 / 网络」五组打勾，最后给出结论：

| 结论 | 含义 | 怎么办 |
|---|---|---|
| ✓ 环境就绪，可以安装 | 只差依赖（`○` 那几项，安装时自动补） | `node setup.mjs` |
| ✓ 环境齐全，可以直接启动 | 已经装过了 | `npm start` |
| ✗ 还不能装 | 有**阻断项**，通常是没装 Node 或 Node 版本太低 | 按报告给的链接装，装完**重开终端**再体检 |
| ! 可以启动，但有功能缺失 | 缺 sing-box 之类，不影响主体 | 可以先装，之后补 |

符号：`✓` 已就绪　`○` 安装时自动装（**不是问题**）　`!` 可选优化　`✗` 必须处理

想给程序读：`node doctor.mjs --json`（返回 `{ ready, blocking[], pending[], warnings[], checks[] }`，有阻断项时退出码 1）。

---

## 唯一需要你手动装的软件

**Node.js 20 或 22 LTS** —— 这是唯一一个不能由脚本代装的（装系统级软件需要管理员确认，脚本不擅自做）。

- 下载：https://nodejs.org/zh-cn/download
- Windows 选 `.msi`，一路下一步；macOS 选 `.pkg` 或 `brew install node`
- 装完**关掉终端重开**，`node -v` 能看到版本才算成功

其余全部自动完成：npm 依赖、Playwright Chromium（约 120MB）、sing-box（约 45MB，用于把 `ss://` `tuic://` 链接转成本地出口）。

细节（每一项为什么需要、装在哪、装不上怎么办）见 `PREREQUISITES.md`。

---

## 装完第一步做什么

1. 新建账号 → 填名称 + **选对国家**（国家决定时区 / 语言 / UA，选错等于白养）
2. 把代理链接贴进「代理链接」框 → 解析 → 生成 `http://127.0.0.1:120xx` → 填进账号代理
3. 点「打开」→ 扫码登录 → 点「自检」看到 `ok: true` 才算这个号可用

完整说明见 `SKILL.md`，设计取舍见 `README.md`。

---

## 两条硬性提醒

- **不要**把旧电脑的 `data/` 目录复制过来。那里是登录态，拷过来等于异地换设备，是账号风险最高的动作。新机器重新扫码登录。
- **不要**把项目放在 OneDrive / 坚果云 / iCloud 同步目录里。同步盘会锁住 Chromium 的 Profile 文件，浏览器直接起不来。
