# 桌面端真机首跑清单(M6 第一步)

目标:在 Windows 上双击 `imtree.exe`,确认「窗口起得来 + 界面是同一份 + 连上后端 + 引擎能配对 + 映射能打开」。
**没有跑通这条之前,不要排托盘/开机自启/装根 CA/`net use` 挂载。**

## 0. 前置(缺一个就会卡住)

| 项 | 检查方式 | 不满足时 |
|---|---|---|
| WebView2 Runtime | Win10 1803+ 一般自带;`C:\Program Files (x86)\Microsoft\EdgeWebView\Application` 是否存在 | 装 Microsoft Edge WebView2 Runtime(Evergreen) |
| 后端 `allowed_origins` 含桌面端 Origin | 见下 | WS 升级会被拒(界面显示"离线"、浏览器控制台 1006) |
| 云端可达 | 浏览器能打开 `https://<后端>` 登录;引擎连的是 **8444 帧口** | 先解决网络/证书 |
| 证书模式 | 公网证书(ECS+Let's Encrypt)→ 内置 ISRG Root X1;自签 → 手上有 `root_ca.crt` | 起引擎会报 TLS 校验失败 |

**Origin 白名单**:Wails v2 在 Windows 上把页面放在 `http://wails.localhost/`。
后端 `config.json` 需要:

```json
{ "allowed_origins": ["http://wails.localhost", "https://<你的前端地址>"] }
```

开发网关(`scripts/dev/gateway.py start`)已自动写入 `http://wails.localhost`(连同本机 5273/4173)。

## 1. 三步配对

1. **网页**「服务」页 → 右上「发配对口令」→ 选 15/30/60/120 分钟 → **复制那串码**
   (只显示一次;关掉就没了,过期就再发一个)。
2. **桌面端**「服务」页 → 「本地转发引擎」卡:
   - 云端帧地址:默认 `<同一主机>:8444`(**是帧口,不是网页 8443,更不是节点 mTLS 隧道 8445** —— 8445 会回 `tls: certificate required`);
   - 证书模式:公网证书 / 自签 CA(自签要选 `root_ca.crt`);
   - 粘贴口令 → 「配对并启动」。
3. **看映射**:引擎起来后,服务清单每行右侧会出现 `127.0.0.1:<端口>` 和「打开」按钮。

## 2. 期望现象(逐条对)

- [ ] 双击 exe:窗口出现,标题 `imtree`,**没有白屏**
- [ ] 界面就是网页那一份(登录页/四栏/投色板一致;不是 Wails 默认模板)
- [ ] 登录后状态显示「在线」
- [ ] 「我的」→ 设备列表里出现第二台设备:**Windows 桌面端**(引擎的独立设备号)
- [ ] 「服务」页能看到自己的服务(来源标「我的」)
- [ ] 配对并启动后状态变「运行中 · online」
- [ ] 映射行出现真实端口;点「打开」用系统浏览器打开对应服务
- [ ] 再次启动 exe:引擎状态文件仍在 `%APPDATA%\imtree\engine.json`(不用重新配对)

## 3. 失败诊断(按现象查)

| 现象 | 最可能原因 | 下一步 |
|---|---|---|
| 窗口白屏 | 资源路径写成了绝对路径(应 `VITE_BASE=./`)或 WebView2 缺失 | 用 `scripts/desktop-build.sh` 重新构建;检查 `frontend/dist/index.html` 里是 `./assets/...` |
| 界面在,但一直「离线」 | 后端 `allowed_origins` 没放行 `http://wails.localhost` | 改 config 后重启后端;看后端日志里 Origin 拒绝 |
| 起引擎立即 `auth_failed` | 口令过期/已用过;或设备号冲突 | 网页重发口令;删 `%APPDATA%\imtree\engine.json` 重试 |
| TLS 握手失败 | 证书模式选错(公网证书却选了自签根) | 换模式重试;自签要选**根 CA**而不是服务端证书 |
| 映射行「未映射」 | 服务未注册 / 节点离线(`node_online=false`) | 先在节点侧注册服务;见下 |
| 「打开」打不开 | 端口被占 / 服务本身没监听 | 换端口重起;先在本机 `curl 127.0.0.1:<port>` |

## 4. 引擎侧日志与状态

- 状态文件:`%APPDATA%\imtree\engine.json`(设备号/私钥/refresh;删掉 = 重新配对)。
- 窗口内调试:`wails build -platform windows/amd64 -debug` 会开 DevTools(右键 → 检查)。
- 引擎事件:界面订阅 `engine:event`(`state` / `services` / `mapping` / `direct` / `error`),卡上会显示 `lastErr`。

## 5. 能自动跑的部分(不需要 Windows)

```bash
bash scripts/e2e-engine.sh         # 一条命令自举环境(网关/节点/假上游)+ 跑数据面 5 项
bash scripts/verify-desktop.sh     # 产物静态验收:PE 头/相对路径/资源是最新/引擎符号/wails.json/CA/Origin 白名单
npm run e2e:engine                 # 真链数据面:网页发口令 → 引擎登录 → 建映射 → 通过映射取到上游内容
go test ./apps/desktop/internal/engine/...   # 引擎状态机(起停/重复启动/参数/错误入状态)
npm run e2e:web                    # 浏览器旅程 25 项(含"壳内界面契约":注入假 window.go 验配对表单)
```

`npm run e2e:engine`(= `bash scripts/e2e-engine.sh`)会自己起网关、编并重启节点、
起假上游,所以不需要手工准备进程;实测连续 3 轮 5/5 —— 引擎连的是 **8444 帧口**;映射端口由系统分配
(例如 44996),通过它对上游的请求能拿到内容,`SIGTERM` 后干净退出。

压测模式(后端 #14 的验收线,当前会红):

```bash
STRESS_SECONDS=600 npm run e2e:engine:stress   # 每秒建流一次;要求 0 失败、0 次隧道断链
```

验收口径与实测(后端 `3c9a15b` 修复后):
- **600 秒:600 次建流全成,`ERR_BAD_FRAME` 新增 0 次**;
- **强杀节点**:失败窗口 ≈8 秒(第 6–13 次),节点回来后继续访问即恢复,**不需要重启引擎**;
- 测试必须走**云端中继**:脚本默认不设 `IMTREE_SVC_LAN_MAP`,若命中直传会直接判失败
  (`映射走云端中继(未命中局域网直传)` 那条断言)。

先跑这三条,再上真机;真机只验"窗口/WebView2/Origin 这些只能在 Windows 上成立的事"。


- `go test ./internal/engine/`:起停幂等、重复启动被拒、参数校验、错误进状态(4 项)。
- `bash scripts/desktop-build.sh windows/amd64`:Web(相对路径)→ 嵌入 → 交叉编译,产出 `apps/desktop/build/bin/imtree.exe`(≈12.4MB)。
- 浏览器侧(无 `window.go`)「服务」页显示"需要桌面客户端"说明,不出现配对表单。
