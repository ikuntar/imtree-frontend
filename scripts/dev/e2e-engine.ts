/**
 * e2e-engine.ts:桌面壳「引擎数据面」的自动化冒烟(不需要 Windows/GUI)。
 *
 * 它验证的是壳里真正跑的那条路:
 *   网页发一次性口令 → 引擎(独立设备)连云端隧道 → 拿到服务表 → 起本地映射
 *   → 通过映射真的取到后端服务的内容。
 *
 * 前置:scripts/dev/gateway.py start + 一个 imtree-node(注册 node-dev:webdav)+ 本文件自起
 *       一个 127.0.0.1:8081 的假服务作为映射目标。
 * 跑法:node --experimental-strip-types scripts/dev/e2e-engine.ts
 */
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { once } from "node:events";

import { ChatService, MemoryKv, NodeTcpTransport } from "../../packages/core-ts/src/index.ts";

const HTTP = process.env.IMTREE_HTTP ?? "127.0.0.1:8443";
const FRAME = process.env.IMTREE_FRAME ?? "127.0.0.1:8444";
// 引擎连"云端帧地址":8444(8445 是节点 mTLS 隧道,会拒无客户端证书的连接)
const CLOUD = process.env.IMTREE_CLOUD ?? "127.0.0.1:8444";
const CA = process.env.IMTREE_CA ?? "workspace/dev-data/pki/root_ca.crt";
const SMOKE = process.env.ENGINE_SMOKE ?? "/tmp/engine-smoke";
const MARKER = `imtree-engine-e2e-${Date.now()}`;
const results: Array<{ name: string; ok: boolean; detail?: string }> = [];

function check(name: string, ok: boolean, detail = ""): void {
  results.push({ name, ok, detail });
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  ${detail}` : ""}`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 假服务:引擎把 node-dev:webdav 映射到本地端口后,请求会转发到这里。 */
const upstream = createServer((_req, res) => {
  res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
  res.end(`upstream-ok:${MARKER}`);
});
upstream.listen(8081, "127.0.0.1");
await once(upstream, "listening");

// 1) 用网页同一套核心登录并签发一次性口令
const caPem = new Uint8Array(readFileSync(CA));
const [frameHost, framePort] = FRAME.split(":");
const svc = await ChatService.open({
  transport: () => new NodeTcpTransport({ host: frameHost!, port: Number(framePort), caPem }),
  httpBaseUrl: `https://${HTTP}`,
  deviceId: "e2e-engine-web",
  kv: new MemoryKv(),
});
await svc.login("alice", "alicepw");
const { code, expiresAt } = await svc.issuePairCode(900);
check("网页侧签发一次性口令", code.length >= 8, `到期 ${new Date(expiresAt * 1000).toISOString()}`);

// 2) 起引擎(与壳里同一份代码路径:apps/desktop/internal/engine)
const child = spawn(SMOKE, [
  "-cloud", CLOUD,
  "-ca", CA,
  "-code", code,
  "-map", "node-dev:webdav=0",
  "-state", `/tmp/imtree-engine-e2e-${Date.now()}.json`,
  "-seconds", "40",
], { stdio: ["ignore", "pipe", "inherit"] });

let mapped: string | null = null;
let sawOnline = false;
const rl = createInterface({ input: child.stdout! });
rl.on("line", (line) => {
  try {
    const ev = JSON.parse(line);
    if (ev.kind === "state" && ev.state === "online") sawOnline = true;
    if (ev.kind === "mapping" && ev.serviceId === "node-dev:webdav" && ev.localAddr) mapped = ev.localAddr;
  } catch {
    /* 非 JSON 行忽略 */
  }
});

for (let i = 0; i < 300 && (!mapped || !sawOnline); i++) await sleep(100);
check("引擎登录成功(state=online)", sawOnline);
check("服务映射建立(mapping 事件带本地地址)", Boolean(mapped), mapped ?? "无");

// 3) 通过映射真的取到内容
if (mapped) {
  // 必须带超时:映射"看起来建立"但隧道半死时,fetch 会无限挂住(实测挂过 >7 分钟)
  try {
    const res = await fetch(`http://${mapped}/`, { signal: AbortSignal.timeout(8000) });
    const body = await res.text();
    check("通过本地映射取到上游内容", res.ok && body.includes(MARKER), `${res.status} ${body.slice(0, 32)}`);
  } catch (e) {
    check("通过本地映射取到上游内容", false, `请求失败:${(e as Error).message}(疑似节点隧道断开,见 batch3 #14)`);
  }
} else {
  check("通过本地映射取到上游内容", false, "没有映射地址,跳过");
}

child.kill("SIGTERM");
const [code2] = (await once(child, "exit")) as [number | null];
check("引擎收到 SIGTERM 后正常退出", code2 === 0 || code2 === null, `exit=${code2}`);
await svc.dispose();
upstream.close();

const failed = results.filter((r) => !r.ok).length;
console.log(`\n总计 ${results.length} 项,失败 ${failed} 项`);
process.exit(failed === 0 ? 0 : 1);
