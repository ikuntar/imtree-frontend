# 从 WSL 自动测 Windows 桌面端(已跑通的部分 + 唯一的人工环节)

结论:**大部分能全自动** —— 启动、验证窗口、判断界面是否白屏/是否我们的 UI、读进程与 WebView2 状态,
都能从 WSL 直接驱动;只有"把自签根装进 Windows 受信任根"这一步必须有人点一次"是"。

## 一、可用的自动化手段(实测)

| 目的 | 命令 | 结果 |
|---|---|---|
| 看 Windows 版本 | `cmd.exe /c ver` | Windows 10.0.26200 |
| 进程/窗口 | `tasklist.exe /FI "IMAGENAME eq imtree.exe"` | 能看到 PID、会话、内存 |
| 启动 GUI | `powershell.exe -NoProfile -Command 'Start-Process "C:\...\imtree.exe"'` | 窗口出现,标题 `imtree` |
| 读窗口标题 | `powershell -Command '(Get-Process imtree).MainWindowTitle'` | `imtree` |
| WebView2 是否起来 | `powershell -Command '(Get-Process msedgewebview2).Count'` | 5 个进程 |
| 截屏 | `powershell -Command 'Add-Type -AssemblyName System.Windows.Forms,System.Drawing; ...CopyFromScreen...'` | 1707×1067 PNG |
| 判断界面 | 把 PNG 交给视觉模型 | 能读出版式/字段/文案(登录页 vs 演示页) |

注意:
- `powershell.exe` 不在 PATH,用绝对路径 `/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe`;
  命令体用**单引号**包住,否则 bash 会把 `$PSVersionTable` 之类展开成空串。
- 输出是 GBK/UTF-16 混排,需要时 `iconv -f GBK -t UTF-8`。
- `cmd.exe /c start ...` 从 WSL 调可能一直挂着(句柄继承),改用 `Start-Process` 立即返回。

## 二、实测发现的两个真问题(已修/待决)

### 1) 壳里没有 `?server=` 会直接进演示模式(已修)
桌面壳从 `http://wails.localhost/` 加载页面,拿不到 `?server=`,于是 `boot()` 把 `demo=true`,
用户看到的是**演示数据**,而且没有任何入口填写真实服务器。
→ 现在:检测到 `window.go`(壳)且没有 `?server=` 时,直接渲染登录页(`shellMode`),
登录页的"服务器地址"默认留空(本地联调填 `https://<主机>:8443`)。

### 2) 自签根装进 Windows 信任根需要人工确认(待决)
`certutil -user -addstore Root ca.crt` 从 WSL 调用会**卡在安全确认框**上(实测 rc=124 超时),
非交互无法完成。已提供 `scripts/windows/trust-ca.cmd`:在 Windows 上双击一次,确认框点"是"即可。

两条出路:
- **A. 人工点一次**(最省事):用户双击 `trust-ca.cmd`,之后全部可自动化。
- **B. 用公网可信证书**(M6 生产路线走 ECS + Let's Encrypt 时天然成立),桌面端本地自签则仍要 A。

备注:测试期间为绕开"证书是 Ed25519"的不确定性,我生成了一套 **ECDSA P-256** 的测试 CA + 服务端证书
(`workspace/wintest-pki/`),并让开发网关的 HTTPS 口使用它(配置项 `tls.cert_file/key_file`)。
**未证实** Ed25519 根能否被 Windows 接受(证书本身扩展合法,但安装被安全框挡住,没测到底)。

## 三、真机自测的推荐流程(你回来时)

```bash
# 1) 让网关对外可连(桌面壳在 Windows 侧连 WSL)
IMTREE_LISTEN_ALL=1 python3 scripts/dev/gateway.py start
# 2) 构建并拷到 Windows
bash scripts/desktop-build.sh windows/amd64
cp apps/desktop/build/bin/imtree.exe /mnt/c/Users/<你>/imtree-test/
# 3) 首次:双击 scripts/windows/trust-ca.cmd 里的证书(点一次"是")
# 4) 启动 exe → 登录页填 https://127.0.0.1:8443 → alice/alicepw
```

之后 `docs/DESKTOP-FIRST-RUN.md` 里的 8 条现象可以逐条对;第 3 步之后我就能把它们也自动化
(坐标点击 + SendKeys + 截图核对),不需要你每次在场。


---

## 四、零证书方案已落地(2026-11-12,实测通过)

壳不再让 WebView 直连后端,而是:

```
WebView(界面) ──http/ws──▶ Go 本地反代 127.0.0.1:<随机端口> ──TLS(pin 根 CA)──▶ 后端
```

- 反代在壳进程里起(`apps/desktop/internal/proxy`),只监听 127.0.0.1,**用户不需要装任何证书**;
- TLS 由 Go 用与引擎同一套根 CA(公网 ISRG 或自签 root_ca.crt)完成;
- 顺带把 CORS 与 Wails Origin 白名单问题一起绕掉(预检本地答、转发时剥掉 Origin)。

**踩到并修掉的两个真问题**:
1. **CSP 把请求拦在门外**:生产构建的 `connect-src 'self' https: wss:` 不允许 `http://127.0.0.1:*`,
   表现是"页面报 ws 连接失败、反代日志一条都没有"(请求根本没发出去)。已加
   `http://127.0.0.1:* ws://127.0.0.1:*`(仅回环)。
2. **壳里没有服务器入口**:壳加载 `http://wails.localhost/`,拿不到 `?server=`,
   之前直接进演示数据。现在检测 `window.go` 就直接给登录页,并显示"公网证书 / 自签 CA"选择。

## 五、Windows 自动化实测结果(全自动,无需人工)

从 WSL 用 PowerShell + UI Automation 驱动,一轮跑完:

| 步骤 | 结果 |
|---|---|
| 启动 exe(`Start-Process`) | 窗口出现,标题 `imtree` |
| UIA 找窗口 / 输入框 | 找到 3 个 Edit(服务器/用户名/口令) |
| 填表(ValuePattern)| 服务器 `https://127.0.0.1:8443`、`alice` / `alicepw` |
| 点"自签 CA"(无 InvokePattern → 退化为按包围盒鼠标点击)| 选中成功 |
| 点"登录" | 进入主界面 |
| 反代日志 | `/v1/me 200`、`/v1/convs 200`、`/v1/users 200` |
| 界面 | 显示 2 个真实会话(bob、一号机房(夜班))与历史消息 |
| 发消息(UIA 聚焦输入框 + SendKeys + Enter)| 后端落库 `seq=70 sender=u-alice body=win-auto-…` |

脚本:`scripts/windows/auto-login.ps1`(必须存成 **UTF-8 带 BOM**,PowerShell 5 否则按 ANSI 解析中文报语法错;
WSL 里用 `python3 -c "write_text(s, encoding='utf-8-sig')"`)。

已知小缺口:反代对 **WebSocket 升级**那条路径没有落日志(`ReverseProxy` 的 hijack 分支不经过我们的
recorder),功能正常但排障时看不到 —— 待补。


---

## 六、引擎数据面也自动跑通了(2026-11-12)

同一套 PowerShell + UIA 继续驱动服务页:

| 步骤 | 结果 |
|---|---|
| 点侧栏「服务」 | 服务清单(来源「我的」)+ 本地转发引擎卡片 |
| 填云端地址 `127.0.0.1:8444`、选「自签 CA」、粘一次性口令 | — |
| 点「配对并启动」 | `运行中 · online · 127.0.0.1:8444` |
| 等 2 秒 | 服务行出现「打开」按钮;引擎自动分配本地映射端口 |
| `netstat` 核对 | `127.0.0.1:56848 → 8444 ESTABLISHED`(引擎)、`127.0.0.1:56849 LISTENING`(映射) |
| 从 Windows `curl http://127.0.0.1:56849/` | 拿到了 WSL 里上游服务的真实响应(**中继链路通**) |
| 点「打开」 | 系统浏览器进程 +3(默认浏览器按规定 URL 打开) |

### 这一轮修的三个真问题(都会让人以为"功能坏了")

1. **自签路线必须手选证书文件** → 改成允许留空,壳回退到 `%APPDATA%\imtree\root_ca.crt`
   (便于预置与自动化;Go 侧本来就支持)。
2. **端口留空 = 不映射**:界面提示写着"空=自动",实现却是空则跳过,于是"引擎起来了但没有任何映射"。
   现在默认把清单里每个服务都映射上(空 → `"0"`,由系统分配)。
3. **映射地址只靠事件推送**:壳里 `window.runtime` 事件通道不一定可用,轮询状态却拿不到地址。
   现在 `EngineStatus.addrs` 由壳维护,界面轮询即可显示地址与「打开」。

顺带:HTTPS 口又切回后端默认的**自签 Ed25519** 证书 —— 因为 TLS 已经全部由 Go 反代完成,
WebView 根本不碰证书,Windows 证书库支持与否不再相关。


---

## 七、窗口尺寸与 DPI 的坑(2026-11-12 实测)

这台机器是 **150% 缩放**。Wails 的 `Width/Height` 是 DIP,所以 `1280x860` 会变成
`1920x1290` 物理像素——比 1080p 的屏幕还高,窗口底部被切在屏幕外。

- 症状:截图里"文件页只有名称列 / 操作列不见了",其实是**窗口宽过屏幕**,右侧被裁;
  UIA 坐标还是物理像素,`下载` 按钮 x=2006 而屏幕只有 2560 宽,看着像"渲染丢了",实际是没显示出来。
- 处理:`main.go` 改成 `WindowStartState: options.Maximised`(默认最大化),`1180x760` 只作为还原时的尺寸。
- 截图:必须让 PowerShell 进程 **DPI aware**(`SetProcessDPIAware()`),再 `PrintWindow(..., PW_RENDERFULLCONTENT)`;
  否则 `PrintWindow` 只画 DIP 大小的那块,看起来"内容被裁一半"。

验证脚本:`scripts/windows/capture-window.ps1`(DPI aware 整窗截图)、
`scripts/windows/open-conv-files.ps1`(对话 → 打开某个会话 → 点「文件 N」拉抽屉)。


---

## 八、服务转发改成"按需映射"(2026-11-16)

以前是启动引擎就把清单里每个服务都开一个本地端口;现在**启动不占端口**,点「映射」才监听。

- 壳:`engine.Manager.Map(serviceID, port)` / `Unmap(serviceID)`,底层是 `imtreeclient.Client.Map/Unmap`
  (运行期可加/减映射,端口冲突原样返回、不动已有映射)。
- 界面:服务行在运行态显示「端口(空=自动) + 映射」;映射后显示 `127.0.0.1:<port>`、「打开」、「停止」。
- 单测:`go test ./internal/engine` 覆盖"未运行时拒绝映射、映射写状态、解映射清状态、端口冲突不脏状态"。

### 验收(headless,可重复)

```bash
bash workspace/probe-ondemand.sh
```

引擎 `-on-demand node-dev:webdav` 启动后按顺序输出:

```
state online → probe before-map → mapping 127.0.0.1:44502 → probe mapped-on-demand
→ probe http-200 "<!DOCTYPE HTML>…" → mapping unmapped
```

即:启动时没有任何映射;点映射才监听;端口真的能转发(取到上游 200);关掉后事件里地址为空。

### 附:壳里的默认云端地址

壳内界面跑在 `wails.localhost`,直接取 `location.hostname` 会得到 `wails.localhost:8444`(连不上)。
现在登录时把用户填的后端地址记下来(`https://host:8443` → `host:8444`)作为引擎默认值。
