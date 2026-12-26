# imtree-frontend

imtree 前端工作区：Web（Svelte 5 + Vite）、桌面壳（Wails/Go）、Android WebView 壳，以及 `packages/core-ts` 协议核心。

## 开发与测试

依赖 Node 22.6+。

```bash
npm test
npm run typecheck
npm run web:build
```

桌面壳 Go 测试在 `apps/desktop` 下运行：

```bash
cd apps/desktop && go test ./...
```

设计与任务文档见 `DESIGN-FRONTEND.md`、`TASKS.md` 和 `docs/`。

## 许可证

本项目采用 **MIT + No Capture License (MITNC-1.1)**，SPDX 标识：`LicenseRef-MITNC-1.1`，版权归 `ikuntar` 所有，详见 [`LICENSE`](LICENSE)。

- 这是 **source-available** 许可，不是 OSI 认可的开源许可；
- `NC` 指 **No Capture**，不是 NonCommercial：非 Excluded Party 可自由使用、修改、分发和商用；被排除的 AI 实验室及其代表使用本作品不获授权；
- 再分发或发布衍生版本时，请保留 `LICENSE` 全文、版权声明与 SPDX 标识；
- 许可证来源：<https://github.com/the-shop/mitnc>（v1.1）。
