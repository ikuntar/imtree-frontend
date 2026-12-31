# imtree

[![在线演示](https://img.shields.io/badge/demo-GitHub%20Pages-1d5fbf)](https://ikuntar.github.io/imtree-frontend/)
[![许可证](https://img.shields.io/badge/license-MITNC--1.1-5f6368)](LICENSE)

**用即时通讯的用户与群关系，转发你的内网资源。**

imtree 是一个自建、邀请制的「会话式资源转发」系统。聊天界面不只是聊天，它同时是身份、关系与授权层：把家里或办公室机器上的 SSH、数据库、Jellyfin、Ollama、游戏服、WebDAV 目录注册为资源节点，授权给某个人、某个群或一张一次性二维码；对方在桌面端 / Android 端点「连接」，服务就会按需映射到本机端口（`127.0.0.1:<port>`）。服务始终跑在你自己的机器上，不需要公网 IP，也不需要在路由器上开端口。

[在线演示](https://ikuntar.github.io/imtree-frontend/) · [后端仓库](https://github.com/ikuntar/imtree) · [协议与 HTTP 契约](https://github.com/ikuntar/imtree/tree/dev/docs)

本仓库是 imtree 的客户端工作区：同一套 Web 界面同时服务浏览器、Windows 桌面壳（Wails/Go）和 Android WebView 壳，协议核心抽成独立的 `@imtree/core` 包，三端共用。

![离线演示服务页：用即时通讯的用户与群关系转发内网资源](assets/screenshots/demo-services.png)

## 它解决什么问题

远程访问内网资源通常意味着公网 IP / DDNS、路由器端口映射、内网穿透工具、把文件先传到网盘再发链接、给每个人建账号或发永久链接。imtree 用已有的会话与群关系做授权模型：

- **资源归节点，授权归用户 / 群 / 会话**：资源节点把本机服务以出站隧道接入云端；服务归属真实账号（属主），不需要在软件里另外维护一套账号体系。
- **权限跟着关系走**：授权给个人（默认 2 小时）、授权给群（长期有效，入群生效、退群立即失效），或者发一次性临时分享（扫码 / 链接，到期自动失效，接收方无需登录聊天账号）。
- **协议无关的端口转发**：HTTP 可直接在客户端内打开，WebDAV 共享目录可挂载为盘符或应用内浏览；TCP / UDP 服务（SSH、RDP、PostgreSQL、游戏服、DNS…）映射到本机端口后，用原有客户端连接即可。
- **流量不落盘**：服务转发走「云端鉴权 + 管道透传」，不解析、不存储内层流量；共享目录直读节点文件，不把大文件先搬进云盘。
- **不需要公网 IP**：节点主动出站连接云端网关；同局域网可走 LAN 节点转发 / 直连加速，跨网自动走云端中转。

## 适用场景

- **家庭实验室 / 自托管服务**：在家里 NAS 或小主机上跑 Home Assistant、Jellyfin、Ollama、Immich 等 Web 服务，出门在手机 / 电脑上按需映射访问；不必为每个服务配置路由器端口映射或 DDNS。
- **小团队共享内网工具**：把公司 / 工作室的 Git、Grafana、内部管理后台、测试环境按群授权给同事；新成员入群即可用，离群或成员变更立刻失效。
- **开发与调试**：把本地数据库、Jupyter、Webhook / 回调服务、游戏服临时分享给同事或朋友；对方客户端本地端口就是入口，不需要先部署到公网。
- **临时支援与运维**：设备出问题时，把 SSH / RDP 用一次性二维码临时分享给协助者；到期自动失效，不需要为他建账号或改防火墙。
- **没有公网 IP 的受限网络**：节点只发起出站连接，适合家庭宽带、校园网、公司内网等无法做入站端口映射的环境。

## 在线演示

打开 **<https://ikuntar.github.io/imtree-frontend/>** 直接进入纯前端离线演示（示例数据，不连接任何服务器）：

1. **服务**：8 个示例服务覆盖 HTTP / TCP / UDP；点「连接 / 打开」会模拟映射到 `127.0.0.1:<端口>`。切到「我分享的」看按群 / 按人授权与一次性临时分享记录。
2. **对话**：示例群聊演示在「家庭实验室」群里授权 Ollama / Jellyfin、单独授权 SSH、临时分享给朋友的完整过程。
3. **文件**：共享目录与附件的只读示例（不是演示重点；资源转发不靠云盘）。

> 离线演示只展示界面与交互模型，不会真的监听端口或连接任何服务器；真实连接由桌面端 / Android 端的本地转发引擎完成。

![群聊示例：按群授权、单独授权与端口映射讨论](assets/screenshots/demo-chat.png)

## 核心功能

### 资源转发（重点）

- 资源节点 `imtree-node` 注册本机服务与共享目录；出站 mTLS 隧道接入云端，无需公网端口。
- 服务支持 HTTP / TCP / UDP；共享目录走 WebDAV 可挂载为盘符或在应用内浏览；客户端按需映射到 `127.0.0.1:<port>`，支持自动分配或固定端口。
- 授权对象支持个人、群 / 会话、agent 与临时分享；撤销、退群、解散群都会级联失效。
- 临时分享使用一次性 ticket 与二维码：HTTP / WebDAV 可用浏览器，其他协议用 App「仅转发模式」只映射该服务。
- 同局域网优先走 LAN 节点转发或直连，跨网经云端流式转发；节点离线时服务状态可见。
- WebDAV 共享目录可挂载为盘符（Windows）或在应用内浏览；大文件直读不落云盘。

### 协作基础

- 实时消息：WS / 裸 TCP 双传输、断线补拉、已读游标、群管理、消息撤回（消息不可编辑）、本地待发账本。
- 云盘与附件：分片上传 / 断点续传、SHA-256 校验、配额、缩略图与文件抽屉。
- 邀请制账号：首个管理员离线自举，管理员签发邀请码 / 建号 / 停用 / 重置口令；口令、邮箱验证码、扫码登录（手机批准 + 桌面二次确认）、设备管理、管理台审计。
- 自托管部署：Web 可独立静态托管；桌面 / Android 壳通过本地回环反代隔离 TLS / CORS / 证书问题，支持公网证书与自签根 CA 两种信任模式。

## 客户端形态

| 形态 | 路径 | 能力 |
|---|---|---|
| Web / PWA | `apps/web` | 控制面：聊天、云盘、服务授权 / 管理、临时分享；浏览器可直接打开经 `/proxy` 的 HTTP / WebDAV 服务，但不能监听本地端口或挂盘符 |
| Windows 桌面壳 | `apps/desktop` | 内嵌 Web 界面 + 本地 Go 转发引擎；按需端口映射、WebDAV 挂载、自签 CA 信任、系统通知与安装包 |
| Android 壳 | `apps/android` | Kotlin WebView 壳 + 本机 Go 进程 `libimtreeshell.so`；复用同一套界面与引擎，支持 `imtree://share` 仅转发模式 |
| 协议核心 | `packages/core-ts` | 零运行时依赖 TypeScript 实现：帧协议、认证 / 续期、消息与文件、服务与授权、二维码登录；`conformance/` 为错误码与字节级回归夹具 |

## 仓库结构

```
apps/web/            Web 前端（Svelte 5 + Vite）
apps/desktop/        Windows 桌面壳（Wails v2 + Go，含 vendored Wails 修复）
apps/android/        Android WebView 壳（Kotlin + Gradle）
packages/core-ts/    协议核心（@imtree/core，零运行时依赖）
conformance/         协议 / 错误码回归夹具
scripts/             构建、验证、e2e 与开发工具
docs/                契约快照与设计 / 审计 / 验收文档（详见文末）
workspace/           本地草稿与探针数据（已忽略，不入库）
```

## 环境要求

- **Node.js 22.6+**、npm
- **Go 1.26+**（桌面壳与 Android 壳的 Go 进程；需要后端 `pkg/imtreeclient`）
- 构建 Android 还需要 Android SDK/NDK 与 Gradle 环境；构建 Windows 桌面壳需要 Wails CLI v2.17.0
- 本仓库的 `apps/desktop/go.mod` 用 `replace imtree => ../../../imtree` 复用同级目录的后端克隆，请将后端仓库克隆到 `imtree` 且与本仓库保持同级

## 快速开始

```bash
npm install
npm test              # core-ts 单测
npm run typecheck
npm run web:build     # 构建 Web 产物到 apps/web/dist
```

本机联调 Web：

```bash
# 先在 ../imtree 起开发网关（详见后端 README）
python3 scripts/dev/gateway.py start
npm run web:dev       # Vite 开发服务器，默认 http://127.0.0.1:5273
```

运行端到端测试：

```bash
npm run e2e           # core-ts ↔ 后端双传输 e2e（需先构建后端 imtreed）
npm run e2e:web       # Playwright 浏览器旅程
npm run e2e:engine    # 桌面引擎 e2e
npm run verify:desktop
```

### 构建 Windows 桌面端

```bash
bash scripts/desktop-build.sh windows/amd64
bash scripts/verify-desktop.sh
# 产物：apps/desktop/build/bin/imtree.exe
```

桌面壳内嵌 Web 产物，并自带本地回环反代；连接自签 HTTPS 后端时在登录页「高级网络设置（自签证书）」选择「自签 CA」并指定根证书即可，无需给系统安装证书。

### 构建 Android 端

```bash
bash scripts/android-build.sh           # 生成 APK
ANDROID_SERIAL=<设备> bash scripts/android-build.sh --install
```

Android 壳的调试说明、真机测试与仅转发模式见 `docs/ANDROID.md` 与 `DESIGN-FRONTEND.md`。

## 登录与服务器地址

- Web 端默认使用当前页面 origin（开发模式用 `dev`），也可以在登录页填写完整地址（例如 `https://your-server:8443`）或带 `?server=` 参数。
- 桌面 / Android 壳会记住上次连接的服务器和证书模式；没有历史记录时地址为空。
- 填写完服务器地址后会立即校验：格式错误、非 imtree 服务、跨源白名单未放行、地址不可达或 HTTPS 证书不受信任都会在输入框下方给出提示。浏览器端遇到自签证书需要在本机系统 / 浏览器中手动安装并信任该证书，或让服务器改用受信任证书。
- 手机 / 桌面扫码登录的二维码地址由后端生成；API 与协议细节见 [后端文档](https://github.com/ikuntar/imtree/tree/dev/docs)。

## 部署方式

同一份前端产物支持两种静态托管，互不影响：

- **GitHub Pages（公开展示 / 给其他人用，纯离线演示）**：`.github/workflows/pages.yml` 自动构建部署到 `https://<user>.github.io/<repo>/`。构建时 `VITE_BASE` 自动取 `/<repo>/`，设置 `VITE_DEMO_ONLY=1`，打开页面直接进入离线演示，不连接任何后端；不配置 `VITE_DEFAULT_SERVER`、不申请 ECS/API 的 CORS 白名单。
  1. `Settings → Pages` 的 Source 设为 **GitHub Actions**；
  2. 推送到 `main`，或手动触发 `Deploy web to GitHub Pages`；
  3. 如果改用自定义域名根路径（例如 `https://show.example.com`），把 workflow 里的 `VITE_BASE` 改为 `/`，并在 Pages 设置里填写自定义域名。
- **Cloudflare Pages（个人自用，连接真实后端）**：在 Cloudflare Dashboard 用 Git 连接本仓库，Root directory 留空，Build command 填 `npm run web:build`，Output directory 填 `apps/web/dist`，环境变量设置 `NODE_VERSION=22.6`（或依赖仓库 `.nvmrc`）与 `VITE_DEFAULT_SERVER`（后端 API 公网地址）；不要设置 `VITE_DEMO_ONLY` / `VITE_ENABLE_DEMO`。绑定自定义域名（如 `app.example.com`）后，可在 Cloudflare Zero Trust 中为该域名加 Access 策略只允许自己的邮箱；Pages 默认的 `*.pages.dev` 需另加 Access 或 Bulk Redirect 到自定义域名，避免绕过限制。
- **后端配合（只有 Cloudflare 个人站需要）**：把 Cloudflare 前端 Origin（例如 `https://app.example.com`）加入 `/var/lib/imtree/config.json` 的 `allowed_origins`；GitHub Pages 演示站不连后端，无需加入白名单。API 必须配置浏览器信任的 HTTPS 证书（自签证书会被浏览器 `fetch`/WebSocket 拒绝）；如使用扫码登录 / 临时分享，把 `public_url` 设为 API 公网基地址。跨域白名单、`public_url` 与证书细节见后端 README / RUNBOOK。

## 文档

| 文档 | 内容 |
|---|---|
| [DESIGN-FRONTEND.md](DESIGN-FRONTEND.md) | 前端形态、结构、不变量与假设默认值 |
| [PLAN-FRONTEND.md](PLAN-FRONTEND.md) | 里程碑、验收与风险 |
| [TASKS.md](TASKS.md) | 任务清单与验证记录 |
| [docs/](docs/) | 后端契约快照与设计 / 审计文档（`API.md`、`PROTOCOL.md`、`ERRORS.md`、`DESKTOP-FIRST-RUN.md`、`ANDROID.md` 等） |
| [AGENTS.md](AGENTS.md) | 仓库工作约定与公开仓库防泄露规则 |

## 许可证

本项目采用 **MIT + No Capture License (MITNC-1.1)**，SPDX 标识：`LicenseRef-MITNC-1.1`，版权归 `ikuntar` 所有，详见 [`LICENSE`](LICENSE)。

- 这是 **source-available** 许可，不是 OSI 认可的开源许可；
- `NC` 指 **No Capture**，不是 NonCommercial：非 Excluded Party 可自由使用、修改、分发和商用；被排除的 AI 实验室及其代表使用本作品不获授权；
- 再分发或发布衍生版本时，请保留 `LICENSE` 全文、版权声明与 SPDX 标识；
- 许可证来源：<https://github.com/the-shop/mitnc>（v1.1）。
