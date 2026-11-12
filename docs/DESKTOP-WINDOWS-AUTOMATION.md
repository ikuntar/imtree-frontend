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
