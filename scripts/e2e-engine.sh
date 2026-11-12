#!/usr/bin/env bash
# e2e-engine.sh:把「引擎数据面」自动化测试跑起来 —— 缺什么补什么(网关/节点/假上游)。
#
# 之前只给了一条裸命令,e2e:engine 在网关没起时会直接 ECONNREFUSED 8444;
# 自动化测试不该要求人先手工起三个进程,所以这里做前置编排:
#   1. 网关(8443/8444/8445):不在就 python3 scripts/dev/gateway.py start
#   2. 节点(imtree-node,注册 node-dev:webdav):二进制不在就编,进程不在就起,
#      并等到日志出现「隧道会话就绪」
#   3. 跑 scripts/dev/e2e-engine.ts(它自己起 127.0.0.1:8081 的假上游)
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

log() { printf '==> %s\n' "$*"; }

# ---------------------------------------------------------------- 1) 网关
if ! python3 scripts/dev/gateway.py status 2>/dev/null | grep -q '"alive": true'; then
  log "网关未运行:启动(会构建后端,首次较慢)"
  python3 scripts/dev/gateway.py start >/tmp/gateway-start.log 2>&1 || {
    tail -20 /tmp/gateway-start.log
    echo "网关启动失败(日志见上)" >&2
    exit 1
  }
fi
for i in $(seq 1 60); do
  if (exec 3<>/dev/tcp/127.0.0.1/8444) 2>/dev/null; then exec 3>&- 3<&-; break; fi
  sleep 1
done
if ! python3 scripts/dev/gateway.py status 2>/dev/null | grep -q '"alive": true'; then
  echo "等待网关 8444 超时" >&2; exit 1
fi
log "网关就绪(8443/8444/8445)"

# ---------------------------------------------------------------- 1.5) 引擎冒烟二进制(/tmp 会被清,每次缺就编)
if [ ! -x /tmp/engine-smoke ]; then
  log "编译 engine-smoke(桌面壳引擎的无 GUI 入口)"
  ( cd "$ROOT/apps/desktop" && GOPROXY=goproxy.cn,direct GOTOOLCHAIN=auto \
      go build -o /tmp/engine-smoke ./cmd/engine-smoke ) || { echo "编译 engine-smoke 失败" >&2; exit 1; }
fi

# ---------------------------------------------------------------- 2) 节点(每次重启,保证状态干净)
# 必须等旧节点真的退出:它处于退避重连时会等到下一次尝试才响应 SIGTERM(最长 1 分钟),
# 新旧两个同 node-id 抢会话会让"就绪"日志骗人,测试随机失败/挂住。
pkill -x imtree-node >/dev/null 2>&1 || true
for _ in $(seq 1 20); do pgrep -x imtree-node >/dev/null || break; sleep 0.25; done
if pgrep -x imtree-node >/dev/null; then pkill -9 -x imtree-node; sleep 0.5; fi
if [ ! -x /tmp/imtree-node ]; then
  log "编译 imtree-node"
  ( cd "$HOME/project/imtree" && GOPROXY=goproxy.cn,direct GOTOOLCHAIN=auto \
      go build -o /tmp/imtree-node ./cmd/imtree-node ) || { echo "编译节点失败" >&2; exit 1; }
fi
# 不设 IMTREE_SVC_LAN_MAP:让服务只走 **云端中继**(direct_hint=relay)。
# 设了 LAN 的话引擎会走直传短路,直接连 127.0.0.1:8081,根本不经过节点隧道 ——
# 那样"杀节点"也不会断,等于没测到中继路径(踩过:一度以为自己测的是中继)。
log "启动节点(node-dev,webdav→127.0.0.1:8081,relay)"
: > /tmp/imtree-node.log
( cd "$HOME/project/imtree" && \
  IMTREE_CLOUD_ADDR=127.0.0.1:8445 \
  IMTREE_CA="$ROOT/workspace/dev-data/pki/root_ca.crt" \
  IMTREE_NODE_ID=node-dev \
  IMTREE_NODE_USER=alice IMTREE_NODE_PASS=alicepw \
  IMTREE_SVC_MAP="node-dev:webdav=127.0.0.1:8081,node-dev:ssh=127.0.0.1:22" \
  IMTREE_NODE_CERT="$ROOT/workspace/dev-data/pki/node-dev.crt" \
  IMTREE_NODE_KEY="$ROOT/workspace/dev-data/pki/node-dev.key" \
  setsid /tmp/imtree-node >>/tmp/imtree-node.log 2>&1 & )
for i in $(seq 1 30); do
  grep -q "隧道会话就绪" /tmp/imtree-node.log 2>/dev/null && break
  sleep 1
done
if ! grep -q "隧道会话就绪" /tmp/imtree-node.log 2>/dev/null; then
  tail -10 /tmp/imtree-node.log
  echo "节点未连上云端(日志见上)" >&2; exit 1
fi
log "节点隧道就绪"

# ---------------------------------------------------------------- 3) 测试本身
log "跑引擎数据面用例"
NODE_EXTRA_CA_CERTS="$ROOT/workspace/dev-data/pki/root_ca.crt" \
  timeout "$(( ${STRESS_SECONDS:-120} * 2 + 120 ))" node --experimental-strip-types scripts/dev/e2e-engine.ts "$@"
