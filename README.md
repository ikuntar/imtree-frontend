# imtree-frontend

[imtree](https://github.com/ikuntar/imtree) 的前端与多端客户端工作区：同一套 Web 界面同时服务浏览器、Windows 桌面壳（Wails/Go）和 Android WebView 壳，协议核心抽成独立的 `@imtree/core` 包，三端共用。

> 后端仓库：[ikuntar/imtree](https://github.com/ikuntar/imtree)（协议文档与 HTTP 契约见其 `docs/`）。

## 这是什么

imtree 是自建、邀请制的会话式信息交互系统（IM + 云盘 + 服务转发）。本仓库提供：

- **Web 界面**（`apps/web`）：Svelte 5 + Vite；聊天、云盘、服务与共享目录、管理台、扫码登录/临时访问。
- **Windows 桌面壳**（`apps/desktop`）：Wails v2 + Go；内嵌 Web 产物，同时通过原生能力提供本地回环反代、引擎控制、自签 CA 信任、系统通知与安装包。
- **Android 壳**（`apps/android`）：Kotlin WebView 壳 + 本机 Go 进程（`libimtreeshell.so`），复用同一套 Web 界面和引擎协议。
- **协议核心**（`packages/core-ts`）：零运行时依赖的 TypeScript 实现，覆盖帧协议、认证/续期、消息与文件、服务与授权、二维码登录等；`conformance/` 是错误码与字节级回归夹具。

## 功能概览

- 邀请制账号、首个管理员离线自举、管理员签发邀请码/建号/停用/重置口令。
- 实时消息：WS/裸 TCP 双传输、断线补拉、已读游标、群管理、消息撤回（消息不可编辑）、本地待发账本。
- 云盘与附件：分片上传/断点续传、SHA-256 校验、配额、缩略图、预览与文件抽屉。
- 服务与共享目录：显式授权、会话绑定、临时分享/仅转发模式、桌面端按需端口映射、WebDAV 挂载与内置文件浏览器。
- 登录与安全：口令登录、邮箱验证码、扫码登录（手机批准 + 桌面二次确认）、设备管理、密码重置、管理台审计。
- 自托管部署：浏览器直连或反向代理皆可；桌面/Android 壳通过本地回环反代隔离 TLS/CORS/证书问题，支持公网证书与自签根 CA 两种信任模式。
- 离线演示：默认隐藏；UI 审计/开发时可通过构建变量 `VITE_ENABLE_DEMO=1`、浏览器 `localStorage` 的 `imtree.demoEnabled=1`，或显式 URL `?demo=1` 开启。

## 仓库结构

```
apps/web/            Web 前端（Svelte 5 + Vite）
apps/desktop/        Windows 桌面壳（Wails v2 + Go，含 vendored Wails 修复）
apps/android/        Android WebView 壳（Kotlin + Gradle）
packages/core-ts/    协议核心（@imtree/core，零运行时依赖）
conformance/         协议/错误码回归夹具
scripts/             构建、验证、e2e 与开发工具
docs/                契约快照与设计/审计/验收文档（详见文末）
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
- 桌面/Android 壳会记住上次连接的服务器和证书模式；没有历史记录时地址为空。
- 填写完服务器地址后会立即校验：格式错误、非 imtree 服务、跨源白名单未放行、地址不可达或 HTTPS 证书不受信任都会在输入框下方给出提示。浏览器端遇到自签证书需要在本机系统/浏览器中手动安装并信任该证书，或让服务器改用受信任证书。
- 手机/桌面扫码登录的二维码地址由后端生成；API 与协议细节见 [后端文档](https://github.com/ikuntar/imtree/tree/dev/docs)。

## 部署 Web 版到 GitHub Pages

仓库提供了 `.github/workflows/pages.yml`，构建 `apps/web/dist` 并发布到 Pages。页面使用根路径（manifest/sw/图标均为 `/` 开头），因此需要绑定自定义域名（例如 `app.example.com`，DNS CNAME 到 `<user>.github.io`）；如果使用 `https://<user>.github.io/imtree-frontend/` 这种项目子路径，需要额外调整 `VITE_BASE`、manifest、图标和 Service Worker 路径。

1. 在仓库 `Settings → Secrets and variables → Actions → Variables` 添加 `IMTREE_DEFAULT_SERVER`，填后端公网地址（例如 `https://api.example.com:8443`）；构建时会注入为 `VITE_DEFAULT_SERVER`，登录页默认填入该地址，浏览器也可手动修改。
2. 在仓库 `Settings → Pages` 将 Source 设为 **GitHub Actions**，并填写自定义域名；Page 的 CNAME 记录指向 `<user>.github.io`（不要在 CDN 上开启代理，否则自定义域验证/证书可能失败）。
3. 后端需要：把 Pages 的 Origin（不含路径，例如 `https://app.example.com`）加入 `allowed_origins`；为 API 配置浏览器信任的 HTTPS 证书（自签证书不会被浏览器 `fetch`/WebSocket 接受）；如用到扫码/临时分享链接，把 `public_url` 设为 API 公网基地址。
4. 推送到 `main`（或手动触发 `Deploy web to GitHub Pages`），等待 Actions 部署完成，再用 Pages 域名打开登录页验证：地址已预填、`/v1/auth/capabilities` 可访问、WS 能连接。

## 文档

| 文档 | 内容 |
|---|---|
| [DESIGN-FRONTEND.md](DESIGN-FRONTEND.md) | 前端形态、结构、不变量与假设默认值 |
| [PLAN-FRONTEND.md](PLAN-FRONTEND.md) | 里程碑、验收与风险 |
| [TASKS.md](TASKS.md) | 任务清单与验证记录 |
| [docs/](docs/) | 后端契约快照与设计/审计文档（`API.md`、`PROTOCOL.md`、`ERRORS.md`、`DESKTOP-FIRST-RUN.md`、`ANDROID.md` 等） |
| [AGENTS.md](AGENTS.md) | 仓库工作约定与公开仓库防泄露规则 |

## 许可证

本项目采用 **MIT + No Capture License (MITNC-1.1)**，SPDX 标识：`LicenseRef-MITNC-1.1`，版权归 `ikuntar` 所有，详见 [`LICENSE`](LICENSE)。

- 这是 **source-available** 许可，不是 OSI 认可的开源许可；
- `NC` 指 **No Capture**，不是 NonCommercial：非 Excluded Party 可自由使用、修改、分发和商用；被排除的 AI 实验室及其代表使用本作品不获授权；
- 再分发或发布衍生版本时，请保留 `LICENSE` 全文、版权声明与 SPDX 标识；
- 许可证来源：<https://github.com/the-shop/mitnc>（v1.1）。
