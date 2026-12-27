# imtree-frontend 工作约定(AGENTS.md)

## 项目与开发
- imtree 前端:Web(Svelte 5 + Vite)、桌面壳(Wails/Go)、Android WebView 壳、`packages/core-ts` 协议核心;设计与任务见 `DESIGN-FRONTEND.md`、`TASKS.md`、`docs/`。
- 测试/构建:`npm test`、`npm run typecheck`、`npm run web:build`;`apps/desktop` 跑 `go test ./...`。
- `apps/desktop/go.mod` 用 `replace imtree => ../../../imtree` 复用同级目录的后端克隆,本地需保持 `imtree` 与 `imtree-frontend` 同级。
- `workspace/` 整个目录只放本地草稿、`dev-data/`、探针/真机测试脚本、截图、新产生的交接/协作底稿(如 `BACKEND-HANDOFF-*.md`)(已整体 gitignore);构建产物 `apps/android/app/build`、`*.so`、`webdist` 等不入库。

## 公开仓库与防泄露约定(强制:每次提交都要遵守)
- 本仓库将公开到 GitHub;只提交可公开的代码与文档。任何提交前先过一遍本节。
- 禁止入库:真实密码/口令/token/cookie、`*.key`/私钥 `*.pem`、`.env*`、`*.jks`/`*.keystore`、`*.db`/`*.sqlite`、日志/备份/转储、`dist/`、`webdist/`、`*.apk`/`*.exe`/`*.so`、设备序列号;测试私钥测试运行时生成,不写死。
- 文字脱敏:不写真实公网/内网 IP、域名、主机名、账号、手机号/邮箱、个人本机路径(如 `/home/<user>`、`C:\Users\<user>`)、安全组/端口细节、内部事故/审计/交接文档;占位统一用 `203.0.113.10`、`server.example.com`、`user@example.com`、`/opt/imtree`、`/home/dev`。
- `docs/` 契约文档由后端仓库同步而来:同步/改动后 grep 敏感模式,避免把内部地址/信息带进前端仓库。
- 提交前:逐文件 `git add <path>`(别 `git add -A`);检查 `git status --short` 与 `git diff --cached`;扫描 staged diff 的 `PRIVATE KEY|password|secret|token|/home/|/Users/|真实 IP`;建议跑 gitleaks。
- 绝不提交/分享 `.git/config`、git bundle、备份目录、`~/.git-credentials`;remote URL 不带密码,用 SSH/credential helper。
- 误提交密钥/凭据:先立刻轮换/吊销,再用 `git filter-repo` 清历史;已公开的一律视为已泄露,不能只删文件。
- 2026-12-26 已重写历史脱敏(移除 `workspace/` 探针与测试私钥、真实 IP/路径换成占位值);旧 commit hash 已失效,映射见本机 `.git/filter-repo/commit-map`;旧 Gitea 仓库仅作私有存档,不混用、不公开。
- 不执行 `git clean -fdx`/`-fdX`(会删掉被忽略的 `workspace/` 本地数据)。
