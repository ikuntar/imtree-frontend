#!/usr/bin/env bash
# 应用内嵌节点(pkg/nodecore)真链集成验收:
# 1. 确保开发网关按当前后端工作区(f82194d+)运行
# 2. 用 alice/bob 经 NodeTcpTransport(pin root_ca.crt)登录拿 L2 access_token 并创建测试群
# 3. 运行 apps/desktop/cmd/localnode-smoke 全 8 项验收
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CREDS="$ROOT/workspace/dev-data/dev-creds.json"
CA="$ROOT/workspace/dev-data/pki/root_ca.crt"

if [ ! -f "$CREDS" ] || [ ! -f "$CA" ]; then
  echo "先启动开发网关: python3 scripts/dev/gateway.py start" >&2
  exit 1
fi

read -r ALICE_TOK BOB_TOK CONV_ID < <(NODE_TLS_REJECT_UNAUTHORIZED=0 node --experimental-strip-types - <<'NODE'
import { readFileSync } from "node:fs";
import { ImtreeClient, MemoryCredentials, NodeTcpTransport } from "./packages/core-ts/src/index.ts";

const creds = JSON.parse(readFileSync("workspace/dev-data/dev-creds.json", "utf8"));
const caPem = readFileSync("workspace/dev-data/pki/root_ca.crt", "utf8");

async function login(user, pass) {
  const c = new ImtreeClient({
    deviceId: `smoke-ln-${user}-${Date.now()}`,
    credentials: new MemoryCredentials(),
    transport: async () => NodeTcpTransport.create({ host: "127.0.0.1", port: 8444, caPem }),
  });
  await c.connect();
  const ok = await c.authPassword(user, pass);
  c.close();
  return ok.access_token;
}

const aTok = await login("alice", creds.alice);
const bTok = await login("bob", creds.bob);

const res = await fetch("https://127.0.0.1:8443/v1/convs", {
  method: "POST",
  headers: { "Content-Type": "application/json", Authorization: `Bearer ${aTok}` },
  body: JSON.stringify({ type: "grp", members: ["u-bob"] }),
});
const data = await res.json();
if (!res.ok || !data.conv_id) {
  throw new Error(`创建测试群失败: HTTP ${res.status} ${JSON.stringify(data)}`);
}
console.log(`${aTok} ${bTok} ${data.conv_id}`);
NODE
)

cd "$ROOT/apps/desktop"
IMTREE_ALICE_TOKEN="$ALICE_TOK" \
IMTREE_BOB_TOKEN="$BOB_TOK" \
GOPROXY="${GOPROXY:-goproxy.cn,direct}" \
GOTOOLCHAIN="${GOTOOLCHAIN:-auto}" \
  go run ./cmd/localnode-smoke \
    -http https://127.0.0.1:8443 \
    -frame 127.0.0.1:8444 \
    -node 127.0.0.1:8445 \
    -ca "$CA" \
    -conv "$CONV_ID"
