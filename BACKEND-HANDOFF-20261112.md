# 后端交接:桌面端引擎数据面两个问题(2026-11-12)

> **状态:已闭环(2026-11-12)。** 后端在 `55bb441` 修复,回执见
> `~/project/imtree/docs/FRONTEND-ACTIONS-20261112.md`。真实根因是**两端都不回 PONG**
> (心跳 15s×3 判失联)+ **旧会话清理按 nodeID 全删**(把新会话条目一起删了)。
> 下文"建议排查顺序"第 1 条(core_auth 直写导致半帧交错)**结论不成立**,仅供追溯:
> AUTH/SVC_REG 在帧循环启动前线性执行,没有并发写。

给后端 agent 的自包含说明。**不需要读我们的对话**:现象、复现、证据、怀疑点、验收线都在这里。

- 前端仓库:`~/project/imtree-frontend` @ `f4f02d8`
- 后端仓库:`~/project/imtree` @ `e921782`(工作区干净)
- 环境:本机 WSL;imtreed 由 `scripts/dev/gateway.py` 起(8443 HTTP / 8444 帧 / 8445 节点 mTLS);
  节点 `imtree-node`(node-id `node-dev`,服务 `node-dev:webdav` → 127.0.0.1:8081);
  引擎用 `pkg/imtreeclient`(桌面壳同一个包)。

---

## P1(对应 batch3 #14)· 节点隧道约 40 秒被服务端判 `ERR_BAD_FRAME` 断开,且重连后既有映射不恢复

### 现象

桌面壳(以及任何用 `pkg/imtreeclient` 的宿主)建好映射后,持续使用:

1. 约 **40 秒 / 40 条流**后,服务端给节点回 `ERR_BAD_FRAME frame: 非法帧(断连重连): 长度前缀截断`,
   并把节点隧道断开;
2. 节点按退避重连,2 秒后又"隧道会话就绪";
3. **但已经建立的那条映射从此不再工作**:映射事件仍然显示正常,通过本地端口访问一律 `ECONNRESET`,
   直到宿主重启引擎。

对用户的效果:本地转发"用一会儿就静默失效",而且界面没有任何错误。

### 复现(一条命令)

```bash
cd ~/project/imtree-frontend
STRESS_SECONDS=60 npm run e2e:engine:stress
```

脚本自己会:起网关(若未运行)→ 编/重启 `imtree-node`(保证状态干净)→ 起一个 127.0.0.1:8081
的假上游 → 用网页同一套核心签发一次性口令 → 起引擎(无 GUI,`apps/desktop/cmd/engine-smoke`)
→ **每秒通过映射取一次内容**。

60 秒版本的实测输出(2026-11-12,后端 `e921782`):

```
PASS  网页侧签发一次性口令
PASS  引擎登录成功(state=online)
PASS  服务映射建立(mapping 事件带本地地址)  127.0.0.1:44162
… 压测 60s(每秒 1 次建流;节点断链计数基线 0)
FAIL  压测 60s:全部请求成功(60 次)  失败 20 次,首次 40s 起:fetch failed
FAIL  压测期间节点隧道没有 ERR_BAD_FRAME  新增 1 次
总计 5 项,失败 2 项
```

同时刻节点日志 `/tmp/imtree-node.log`:

```
08:59:07 INFO noded: 隧道会话就绪 cloud=127.0.0.1:8445 node=node-dev services=2
08:59:52 WARN noded: 云端 ERR detail="ERR_BAD_FRAME frame: 非法帧(断连重连): 长度前缀截断"
08:59:52 WARN noded: 隧道断线,退避重连 err="noded: 云端干净断流(帧边界 EOF)" backoff=2s
08:59:54 INFO noded: 隧道会话就绪 cloud=127.0.0.1:8445 node=node-dev services=2
```

### 已排除 / 已确认的事实

| 事实 | 依据 |
|---|---|
| 不是引擎侧帧问题(引擎只用 8444 帧口,单帧写) | 同一次压测里引擎侧无错误事件,`state` 一直 online |
| 节点侧"控制流唯一写入口"本身是加锁的 | `internal/noded/core_bridge.go:73-78` `sendFrame` 持 `writeMu` |
| **但存在绕过该入口的直接写** | `internal/noded/core_auth.go:22`、`:108` 直接 `frame.WriteFrame(ctrl, …)`,不经过 `sendFrame`;重连后补发 AUTH / SVC_REG 时与桥泵并发就可能交错 |
| 服务端写侧是单 writer + `wmu` | `internal/api/registry.go:148/230/247`,writer goroutine 串行写 |
| 失败后旧映射不恢复 | 40s→60s 的 20 次请求全部失败;`mapping` 事件无新事件 |

### 建议排查顺序

1. **先看 `core_auth.go` 的两处直写**:它们与 bridge 的 `sendFrame` 不在同一把锁里;
   重连后 "AUTH + SVC_REG" 与"数据泵"同时在跑,存在半帧交错的可能 ——
   统一改走 `session.sendFrame`(或加同一把 `writeMu`)。
2. 若改完仍复现,再看服务端读侧:`ERR_BAD_FRAME` 的 detail 目前只有"长度前缀截断",
   建议补上"期望读 4 字节 / 实读 N 字节 / 当前连接是否已关闭",便于区分"对端半帧"与"对端已断"。
3. 最后才是帧长与队列:引擎侧泵按 32KiB 切块(`pkg/imtreeclient` 的 `bridgeChunk`),
   节点侧中继的切块大小请一并确认;核没有任何路径拼出 > `max_frame_bytes` 的帧后仍交给 `WriteFrame`。

### 栈的副作用(也要修)

链路重连后,**已建立的 STREAM/映射必须能自愈**(重新 STREAM_OPEN 或返回明确错误让宿主重建)。
现在既有映射静默失效,宿主没有任何可依据的信号 —— 这条单独算一个 bug。

### 验收线(修好后必须成立)

```bash
STRESS_SECONDS=600 npm run e2e:engine:stress
```

三条同时满足才算过:

1. 600 次建流 **0 失败**;
2. 期间 `ERR_BAD_FRAME` 新增 **0 次**;
3. (人工)把节点链路强制断开一次,既有映射在重连后自动恢复(不需要重启引擎)。

---

## P3(对应 batch3 #13)· `GET /v1/services` 的 `node_online` 与 `nodes.tunnel_status` 不一致

### 现象

节点隧道在线(`nodes.tunnel_status='up'`,节点日志"隧道会话就绪"),但 `GET /v1/services`
返回 `node_online=false`,`direct_hint` 也随之退化成 `relay`(按契约 LAN 只来自活表)。
网页据此显示"节点离线:云端转发暂停",用户以为服务挂了。

### 复现

```bash
cd ~/project/imtree-frontend
python3 scripts/dev/gateway.py start           # 起网关
# 起节点(脚本 e2e-engine.sh 的 2)节可直接复用):注册 node-dev:webdav
sqlite3 workspace/dev-data/imtree.db "select id,tunnel_status from nodes"   # 看到 up
# 用任意账号 Bearer 调 GET /v1/services,观察 node_online
```

### 怀疑

属于"网关重启后节点重连"这条路径上的活表会话位没有回填(`internal/adminapi/services_list.go:180`
把活表 `l.Online` 当权威,DB 只是兜底)。也可能是节点重连时旧会话未摘、新会话未登记。

### 影响与验收

- 不影响授权签发(`grants` 的属主判定走 `svcReg.Lookup`,命中即可)与配对;
- 但影响界面可信度:**要求 `node_online` 与真实隧道状态一致**,或明确在文档里写"以哪个为准"。

---

## 交付方式

1. 修完请把后端提交号发回来(以及是否改了契约);
2. 我们这边跑 `STRESS_SECONDS=600 npm run e2e:engine:stress` 判定 P1;
   `node_online` 用上面的 SQL + `GET /v1/services` 对照判定 P3;
3. 如果修复需要改协议/字段语义,请先说明 —— 前端契约快照目前停在 `c279384`,
   我们会先同步快照再改客户端。

## 附:相关代码位置(前端侧,供参考)

| 用途 | 路径 |
|---|---|
| 引擎封装(壳与测试共用) | `apps/desktop/internal/engine/engine.go` |
| 无 GUI 引擎入口(压测用) | `apps/desktop/cmd/engine-smoke/main.go` |
| 数据面用例 | `scripts/dev/e2e-engine.ts`(`--stress [秒]`) |
| 一键自举 + 跑测 | `scripts/e2e-engine.sh` |
| 真机首跑清单 | `docs/DESKTOP-FIRST-RUN.md` |
